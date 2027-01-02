import { GlobalMcpServerName } from "@cafecode/contracts";
import { GlobalMcpStore } from "../../mcp/globalMcpStore.ts";
import { installGlobalMcpProxyRuntime, startRemoteMcpProxy } from "../../mcp/remoteMcpProxy.ts";
import { VisualizationGenerationId } from "@cafecode/contracts/visualizations";
import * as ManagementMcp from "../../mcp/sessionConnection.ts";
import { installVisualizationSessionRuntime } from "../../visualizations/sessionRuntime.ts";
import { buildCafeInstructions } from "../CafeInstructions.ts";
import { readSecretRunnerConnection } from "../../secrets/session.ts";
import { inspectSecretRunnerInstructions } from "../../secrets/runnerInstructions.test.fixture.ts";
import {
  deriveProviderDiagnosticCategory,
  readProviderDiagnosticErrorBody,
} from "@cafecode/shared/providerDiagnostic";
import { providerDiagnosticOccurrenceKey } from "../../persistence/Layers/ProviderActivityDiagnostics.ts";
// @effect-diagnostics nodeBuiltinImport:off
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import type {
  Options as ClaudeQueryOptions,
  Query as ClaudeSdkQuery,
  PermissionMode,
  PermissionResult,
  SDKAssistantMessage,
  SDKControlInterruptResponse,
  SDKMessage,
  SDKResultError,
  SDKResultSuccess,
  SDKSessionWritesLostMessage,
  SDKSystemMessage,
  SDKUserMessage,
  SessionMessage,
  SessionStoreEntry,
} from "@anthropic-ai/claude-agent-sdk";
import { forkSession as forkClaudeSdkSession } from "@anthropic-ai/claude-agent-sdk";
import {
  ApprovalRequestId,
  ClaudeSettings,
  MessageId,
  PROVIDER_SESSION_TITLE_MAX_CHARS,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderItemId,
  ProviderRuntimeEvent,
  RuntimeTaskId,
  SubagentRuntimeId,
  ThreadId,
  TurnId,
  type ProviderSession,
  type RuntimeMode,
  type RuntimeWorkflowPresentation,
} from "@cafecode/contracts";
import { CLAUDE_RESPONSE_LIMIT_MESSAGE } from "@cafecode/shared/claudeResponseLimits";
import { createModelSelection } from "@cafecode/shared/model";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it, vi } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { attachmentRelativePath } from "../../attachmentStore.ts";
import { ServerConfig } from "../../config.ts";
import { storeFileAttachment } from "../../fileAttachmentStore.ts";
import { installSchedulingSessionBroker } from "../../scheduledFollowups/sessionRuntime.ts";
import { getThreadSecretsStore } from "../../secrets/store.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { ProviderAdapterValidationError, type ProviderAdapterError } from "../Errors.ts";
import type { ClaudeAdapterShape } from "../Services/ClaudeAdapter.ts";
import {
  claudeProjectDirectoryName,
  encodeClaudeProjectDirectoryName,
  makeClaudeAdapter,
  resolveClaudeModelSessionOptions,
  type ClaudeAdapterLiveOptions,
} from "./ClaudeAdapter.ts";

const encodeProviderJsonString = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);

// Test-local service tag so the rest of the file can keep using `yield* ClaudeAdapter`.
class ClaudeAdapter extends Context.Service<ClaudeAdapter, ClaudeAdapterShape>()(
  "test/ClaudeAdapter",
) {}

class FakeClaudeQuery implements AsyncIterable<SDKMessage> {
  public supportedCommands?: () => Promise<unknown>;
  private readonly queue: Array<SDKMessage> = [];
  private readonly waiters: Array<{
    readonly resolve: (value: IteratorResult<SDKMessage>) => void;
    readonly reject: (reason: unknown) => void;
  }> = [];
  private done = false;
  private failure: unknown | undefined;

  public readonly interruptCalls: Array<void> = [];
  public readonly stopTaskCalls: string[] = [];
  public readonly backgroundTaskCalls: string[] = [];
  public backgroundTaskResult = true;
  public taskControlFailure: unknown = undefined;
  readonly stopTask = async (taskId: string): Promise<void> => {
    this.stopTaskCalls.push(taskId);
    if (this.taskControlFailure) throw this.taskControlFailure;
  };
  readonly backgroundTasks = async (toolUseId: string): Promise<boolean> => {
    this.backgroundTaskCalls.push(toolUseId);
    if (this.taskControlFailure) throw this.taskControlFailure;
    return this.backgroundTaskResult;
  };
  public readonly cancelAsyncMessageCalls: Array<string> = [];
  public readonly setModelCalls: Array<string | undefined> = [];
  public readonly applyFlagSettingsCalls: Array<
    Parameters<ClaudeSdkQuery["applyFlagSettings"]>[0]
  > = [];
  public flagSettingsFailure: unknown = undefined;
  public readonly setPermissionModeCalls: Array<string> = [];
  public readonly setMaxThinkingTokensCalls: Array<number | null> = [];
  public interruptResponse: SDKControlInterruptResponse | undefined;
  public interruptFailure: unknown = undefined;
  public beforeInterruptResponse: (() => Promise<void>) | undefined;
  public cancelAsyncMessageResult = true;
  public closeCalls = 0;
  public waitForExitCalls = 0;
  public exitFailure: unknown = undefined;
  public beforeExit: (() => void) | undefined;

  readonly waitForExit = async (): Promise<void> => {
    this.waitForExitCalls += 1;
    this.beforeExit?.();
    if (this.exitFailure !== undefined) throw this.exitFailure;
    if (!this.done) throw new Error("Synthetic query has not exited.");
  };

  emit(message: SDKMessage): void {
    if (this.done) {
      return;
    }
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter.resolve({ done: false, value: message });
      return;
    }
    this.queue.push(message);
  }

  fail(cause: unknown): void {
    if (this.done) {
      return;
    }
    this.done = true;
    this.failure = cause;
    for (const waiter of this.waiters.splice(0)) {
      waiter.reject(cause);
    }
  }

  finish(): void {
    if (this.done) {
      return;
    }
    this.done = true;
    this.failure = undefined;
    for (const waiter of this.waiters.splice(0)) {
      waiter.resolve({ done: true, value: undefined });
    }
  }

  readonly interrupt = async (): Promise<SDKControlInterruptResponse | undefined> => {
    this.interruptCalls.push(undefined);
    if (this.interruptFailure !== undefined) throw this.interruptFailure;
    await this.beforeInterruptResponse?.();
    return this.interruptResponse;
  };

  async cancelAsyncMessage(messageUuid: string): Promise<boolean> {
    this.cancelAsyncMessageCalls.push(messageUuid);
    return this.cancelAsyncMessageResult;
  }

  readonly setModel = async (model?: string): Promise<void> => {
    this.setModelCalls.push(model);
  };

  readonly applyFlagSettings: ClaudeSdkQuery["applyFlagSettings"] = async (settings) => {
    this.applyFlagSettingsCalls.push(settings);
    if (this.flagSettingsFailure !== undefined) throw this.flagSettingsFailure;
  };

  readonly setPermissionMode = async (mode: PermissionMode): Promise<unknown> => {
    this.setPermissionModeCalls.push(mode);
    return { mode };
  };

  readonly setMaxThinkingTokens = async (
    maxThinkingTokens: number | null,
    _thinkingDisplay?: "summarized" | "omitted" | null,
  ): Promise<void> => {
    this.setMaxThinkingTokensCalls.push(maxThinkingTokens);
  };

  readonly close = (): void => {
    this.closeCalls += 1;
    if (this.closeFailure !== undefined) throw this.closeFailure;
    this.finish();
  };

  closeFailure: unknown = undefined;

  [Symbol.asyncIterator](): AsyncIterator<SDKMessage> {
    return {
      next: () => {
        if (this.queue.length > 0) {
          const value = this.queue.shift();
          if (value) {
            return Promise.resolve({
              done: false,
              value,
            });
          }
        }
        if (this.failure !== undefined) {
          const failure = this.failure;
          this.failure = undefined;
          return Promise.reject(failure);
        }
        if (this.done) {
          return Promise.resolve({
            done: true,
            value: undefined,
          });
        }
        return new Promise((resolve, reject) => {
          this.waiters.push({
            resolve,
            reject,
          });
        });
      },
    };
  }
}

/**
 * Exercise the SDK's public async-generator behavior rather than the ordinary
 * fake's next-only iterator. A native generator queues return() behind an
 * unresolved next(); exact query.close must release that read before Cafe can
 * join the reader. The optional return gate separately models incomplete
 * cleanup after close was requested, without a provider process or real clock.
 */
function holdClaudeSdkReader(query: FakeClaudeQuery, holdReturn = false) {
  let releaseNext!: () => void;
  const nextGate = new Promise<void>((resolve) => {
    releaseNext = resolve;
  });
  let releaseReturn!: () => void;
  const returnGate = new Promise<void>((resolve) => {
    releaseReturn = resolve;
  });
  let markNextEntered!: () => void;
  const nextEntered = new Promise<void>((resolve) => {
    markNextEntered = resolve;
  });
  let markReturnEntered!: (closeCalls: number) => void;
  const returnEntered = new Promise<number>((resolve) => {
    markReturnEntered = resolve;
  });
  const messages = (async function* (): AsyncGenerator<SDKMessage, void, unknown> {
    markNextEntered();
    await nextGate;
  })();
  let returnCalls = 0;
  query[Symbol.asyncIterator] = () => ({
    next: () => messages.next(),
    return: async () => {
      returnCalls += 1;
      markReturnEntered(query.closeCalls);
      const result = await messages.return(undefined);
      await returnGate;
      return result;
    },
  });
  const originalClose = query.close;
  (query as { close: () => void }).close = () => {
    originalClose();
    releaseNext();
  };
  if (!holdReturn) releaseReturn();
  return {
    nextEntered,
    returnEntered,
    get returnCalls() {
      return returnCalls;
    },
    release: () => {
      releaseNext();
      releaseReturn();
    },
  };
}

/** Complete terminal fixture: avoid disguising incomplete results with casts. */
function makeSuccessfulClaudeResult(sessionId: string): SDKResultSuccess {
  return {
    type: "result",
    subtype: "success",
    is_error: false,
    duration_ms: 1,
    duration_api_ms: 1,
    num_turns: 1,
    result: "",
    stop_reason: "end_turn",
    total_cost_usd: 0,
    usage: {
      cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      inference_geo: "global",
      input_tokens: 0,
      fallback_credit: null,
      iterations: [],
      output_tokens_details: { thinking_tokens: 0 },
      output_tokens: 0,
      server_tool_use: { web_fetch_requests: 0, web_search_requests: 0 },
      service_tier: "standard",
      speed: "standard",
    },
    modelUsage: {},
    permission_denials: [],
    session_id: sessionId,
    uuid: "00000000-0000-4000-8000-000000000000",
  };
}

function makeSessionWriteLoss(sessionId: string): SDKSessionWritesLostMessage {
  return {
    type: "system",
    subtype: "session_writes_lost",
    error_code: "EDQUOT",
    lost: ["transcript", "global_config"],
    // The public protocol permits a previous conversation after /clear. This
    // is lost-write bookkeeping, not authority to replace the current session.
    transcript_session_ids: ["72000000-0000-4000-8000-000000000199"],
    session_id: sessionId,
    uuid: "72000000-0000-4000-8000-000000000200",
  };
}

function makeStoppedClaudeResult(sessionId: string, stopReason: null | "tool_use"): SDKResultError {
  const { result: _result, ...base } = makeSuccessfulClaudeResult(sessionId);
  return {
    ...base,
    subtype: "error_during_execution",
    is_error: true,
    errors: [`[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=${stopReason}`],
    stop_reason: stopReason,
  };
}

/** Fully typed public block fixture; no native provider or profile is involved. */
function makeClaudeResponseLimitAssistant(input: {
  readonly sessionId: string;
  readonly text: string;
  readonly uuid?: SDKAssistantMessage["uuid"];
  readonly error?: SDKAssistantMessage["error"];
  readonly parentToolUseId?: string;
  readonly userMessageUuid?: string;
}): SDKAssistantMessage {
  return {
    type: "assistant",
    session_id: input.sessionId,
    uuid: input.uuid ?? "71000000-0000-4000-8000-000000000030",
    parent_tool_use_id: input.parentToolUseId ?? null,
    ...(input.error ? { error: input.error } : {}),
    ...(input.userMessageUuid ? { user_message_uuid: input.userMessageUuid } : {}),
    message: {
      id: `api-${input.uuid ?? "response-limit"}`,
      type: "message",
      role: "assistant",
      model: "claude-opus-4-6",
      container: null,
      context_management: null,
      diagnostics: null,
      stop_details: null,
      stop_reason: null,
      stop_sequence: null,
      usage: makeSuccessfulClaudeResult(input.sessionId).usage,
      content: [{ type: "text", text: input.text, citations: null }],
    },
  };
}

type ClaudeRefusalDetails = Extract<
  SDKAssistantMessage["message"]["stop_details"],
  { type: "refusal" }
>;

// A fallback credit is private provider state. Give it a distinct synthetic
// marker to detect accidental propagation through chat events or history.
const fixtureCreditToken = "test-only-private-fallback-credit";
function makeClaudeRefusalDetails(
  category: ClaudeRefusalDetails["category"],
): ClaudeRefusalDetails {
  return {
    type: "refusal",
    category,
    explanation: null,
    fallback_credit_token: fixtureCreditToken,
    fallback_has_prefill_claim: null,
    recommended_model: null,
    resumption: null,
  };
}

function makeClaudeRefusalDelta(
  sessionId: string,
  category: ClaudeRefusalDetails["category"],
): SDKMessage {
  return {
    type: "stream_event",
    session_id: sessionId,
    parent_tool_use_id: null,
    uuid: "71000000-0000-4000-8000-000000000086",
    event: {
      type: "message_delta",
      context_management: null,
      delta: {
        stop_reason: "refusal",
        stop_details: makeClaudeRefusalDetails(category),
        container: null,
        stop_sequence: null,
      },
      usage: makeSuccessfulClaudeResult(sessionId).usage,
    },
  };
}

function makeHarness(config?: {
  readonly nativeVersion?: string;
  readonly subagentConcurrencySupported?: boolean;
  readonly newQueryPerSession?: boolean;
  readonly nativeEventLogPath?: string;
  readonly nativeEventLogger?: ClaudeAdapterLiveOptions["nativeEventLogger"];
  readonly cwd?: string;
  readonly baseDir?: string;
  readonly claudeConfig?: Partial<ClaudeSettings>;
  readonly environment?: NodeJS.ProcessEnv;
  readonly resolveEnvironment?: ClaudeAdapterLiveOptions["resolveEnvironment"];
  readonly instanceId?: ProviderInstanceId;
  readonly createQueryError?: Error;
  readonly onAuthStatusChanged?: ClaudeAdapterLiveOptions["onAuthStatusChanged"];
  readonly onCredentialExpiryOwner?: ClaudeAdapterLiveOptions["onCredentialExpiryOwner"];
  readonly forkNativeSession?: ClaudeAdapterLiveOptions["forkNativeSession"];
  readonly deleteNativeSession?: ClaudeAdapterLiveOptions["deleteNativeSession"];
  readonly listNativeSubagents?: ClaudeAdapterLiveOptions["listNativeSubagents"];
  readonly getNativeSubagentMessages?: ClaudeAdapterLiveOptions["getNativeSubagentMessages"];
  /** Narrow in-memory seam for suspending attachment preparation without real provider I/O. */
  readonly readAttachmentFile?: FileSystem.FileSystem["readFile"];
}) {
  const query = new FakeClaudeQuery();
  const queries = [query];
  const createInputs: Array<{
    readonly prompt: AsyncIterable<SDKUserMessage>;
    readonly options: ClaudeQueryOptions;
  }> = [];
  let createInput:
    | {
        readonly prompt: AsyncIterable<SDKUserMessage>;
        readonly options: ClaudeQueryOptions;
      }
    | undefined;

  const adapterOptions: ClaudeAdapterLiveOptions = {
    getNativeVersion: () => config?.nativeVersion,
    getSubagentConcurrencySupport: () => config?.subagentConcurrencySupported ?? false,
    ...(config?.instanceId ? { instanceId: config.instanceId } : {}),
    ...(config?.environment ? { environment: config.environment } : {}),
    ...(config?.resolveEnvironment ? { resolveEnvironment: config.resolveEnvironment } : {}),
    createQuery: (input) => {
      createInput = input;
      createInputs.push(input);
      if (config?.createQueryError) throw config.createQueryError;
      if (config?.newQueryPerSession && createInputs.length > 1) {
        const next = new FakeClaudeQuery();
        queries.push(next);
        return next;
      }
      return query;
    },
    ...(config?.nativeEventLogger
      ? {
          nativeEventLogger: config.nativeEventLogger,
        }
      : {}),
    ...(config?.nativeEventLogPath
      ? {
          nativeEventLogPath: config.nativeEventLogPath,
        }
      : {}),
    ...(config?.onAuthStatusChanged
      ? {
          onAuthStatusChanged: config.onAuthStatusChanged,
        }
      : {}),
    ...(config?.onCredentialExpiryOwner
      ? { onCredentialExpiryOwner: config.onCredentialExpiryOwner }
      : {}),
    ...(config?.forkNativeSession ? { forkNativeSession: config.forkNativeSession } : {}),
    ...(config?.deleteNativeSession ? { deleteNativeSession: config.deleteNativeSession } : {}),
    ...(config?.listNativeSubagents ? { listNativeSubagents: config.listNativeSubagents } : {}),
    ...(config?.getNativeSubagentMessages
      ? { getNativeSubagentMessages: config.getNativeSubagentMessages }
      : {}),
  };

  return {
    layer: Layer.effect(
      ClaudeAdapter,
      Effect.gen(function* () {
        const claudeConfig = decodeClaudeSettings(config?.claudeConfig ?? {});
        const adapter = makeClaudeAdapter(claudeConfig, adapterOptions);
        if (!config?.readAttachmentFile) return yield* adapter;
        const fileSystem = yield* FileSystem.FileSystem;
        return yield* adapter.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fileSystem,
            readFile: config.readAttachmentFile,
          }),
        );
      }),
    ).pipe(
      Layer.provideMerge(
        ServerConfig.layerTest(
          config?.cwd ?? "/tmp/claude-adapter-test",
          config?.baseDir ?? { prefix: "claude-adapter-test-" },
        ),
      ),
      Layer.provideMerge(ServerSettingsService.layerTest()),
      Layer.provideMerge(NodeServices.layer),
    ),
    query,
    queries,
    createInputs,
    getLastCreateQueryInput: () => createInput,
  };
}

const WORKFLOW_FIXTURE_SESSION_ID = "qualified-workflow-fixture-session";
type WorkflowTaskFixtureEvent = Extract<
  ProviderRuntimeEvent,
  {
    readonly type: "task.started" | "task.progress" | "task.completed";
  }
>;
function isWorkflowTaskFixtureEvent(
  event: ProviderRuntimeEvent,
): event is WorkflowTaskFixtureEvent {
  return (
    event.type === "task.started" ||
    event.type === "task.progress" ||
    event.type === "task.completed"
  );
}

type ToolLifecycleFixtureEvent = Extract<
  ProviderRuntimeEvent,
  { readonly type: "item.started" | "item.updated" | "item.completed" }
>;
function isToolLifecycleFixtureEvent(
  event: ProviderRuntimeEvent,
): event is ToolLifecycleFixtureEvent {
  return (
    event.type === "item.started" ||
    event.type === "item.updated" ||
    event.type === "item.completed"
  );
}

/** The .288 stream sibling is deliberately absent from SDKMessage's public
 * union. This narrow synthetic transport fixture exercises the exact received
 * extension, not a request API, native process, provider profile or journal. */
function emitWorkflowFixtureSystemMessage(
  query: FakeClaudeQuery,
  subtype: string,
  fields: Record<string, unknown> = {},
): void {
  query.emit({
    type: "system",
    subtype,
    session_id: WORKFLOW_FIXTURE_SESSION_ID,
    parent_tool_use_id: null,
    uuid: `workflow-fixture-${subtype}`,
    ...fields,
  } as unknown as SDKMessage);
}
function emitWorkflowFixtureInit(
  query: FakeClaudeQuery,
  version = "2.1.288",
  sessionId = WORKFLOW_FIXTURE_SESSION_ID,
  capabilities: string[] = [],
  permissionMode: PermissionMode = "default",
): void {
  // Use a complete typed public init envelope; only workflow_progress itself
  // needs the received-extension cast above. The cwd is inert fixture metadata.
  query.emit({
    type: "system",
    subtype: "init",
    session_id: sessionId,
    uuid: "71000000-0000-4000-8000-000000000133",
    claude_code_version: version,
    apiKeySource: "none",
    cwd: path.resolve(os.tmpdir(), "cafecode-workflow-fixture"),
    tools: [],
    mcp_servers: [],
    model: "claude-opus-5-5",
    permissionMode,
    slash_commands: [],
    output_style: "default",
    skills: [],
    plugins: [],
    capabilities,
  } satisfies SDKSystemMessage);
}
function emitWorkflowFixtureStart(
  query: FakeClaudeQuery,
  fields: Record<string, unknown> = {},
): void {
  emitWorkflowFixtureSystemMessage(query, "task_started", {
    task_id: "workflow-fixture-task",
    tool_use_id: "workflow-fixture-tool",
    task_type: "local_workflow",
    workflow_name: "Provider qualification",
    description: "Qualify received workflow presentation",
    ...fields,
  });
}
function workflowFixtureSnapshot(title = "Inspect provider boundaries", tokens = 123): unknown[] {
  return [
    { type: "workflow_phase", index: 1, title, kind: "parallel" },
    {
      type: "workflow_agent",
      index: 1,
      phaseIndex: 1,
      label: "Review provider",
      model: "claude-sonnet-5-5",
      state: "progress",
      tokens,
      durationMs: 500,
    },
  ];
}

function makeDeterministicRandomService(seed = 0x1234_5678): {
  nextIntUnsafe: () => number;
  nextDoubleUnsafe: () => number;
} {
  let state = seed >>> 0;
  const nextIntUnsafe = (): number => {
    state = (Math.imul(1_664_525, state) + 1_013_904_223) >>> 0;
    return state;
  };

  return {
    nextIntUnsafe,
    nextDoubleUnsafe: () => nextIntUnsafe() / 0x1_0000_0000,
  };
}

async function readFirstPromptText(
  input:
    | {
        readonly prompt: AsyncIterable<SDKUserMessage>;
      }
    | undefined,
): Promise<string | undefined> {
  const iterator = input?.prompt[Symbol.asyncIterator]();
  if (!iterator) {
    return undefined;
  }
  const next = await iterator.next();
  if (next.done) {
    return undefined;
  }
  if (typeof next.value.message.content === "string") {
    return next.value.message.content;
  }
  const content = next.value.message.content[0];
  if (!content || content.type !== "text") {
    return undefined;
  }
  return content.text;
}

async function readFirstPromptMessage(
  input:
    | {
        readonly prompt: AsyncIterable<SDKUserMessage>;
      }
    | undefined,
): Promise<SDKUserMessage | undefined> {
  const iterator = input?.prompt[Symbol.asyncIterator]();
  if (!iterator) {
    return undefined;
  }
  const next = await iterator.next();
  if (next.done) {
    return undefined;
  }
  return next.value;
}

async function readPromptMessages(
  input:
    | {
        readonly prompt: AsyncIterable<SDKUserMessage>;
      }
    | undefined,
  count: number,
): Promise<SDKUserMessage[]> {
  const iterator = input?.prompt[Symbol.asyncIterator]();
  if (!iterator) {
    return [];
  }
  const messages: SDKUserMessage[] = [];
  for (let index = 0; index < count; index += 1) {
    const next = await iterator.next();
    if (next.done) {
      break;
    }
    messages.push(next.value);
  }
  return messages;
}

function promptMessageText(message: SDKUserMessage | undefined): string | undefined {
  if (!message) {
    return undefined;
  }
  if (typeof message.message.content === "string") {
    return message.message.content;
  }
  const content = message.message.content[0];
  if (!content || content.type !== "text") {
    return undefined;
  }
  return content.text;
}

function claudeProjectDirectoryForTest(homePath: string, cwd: string): string {
  return path.join(homePath, ".claude", "projects", claudeProjectDirectoryName(path, cwd));
}

const THREAD_ID = ThreadId.make("thread-claude-1");
const RESUME_THREAD_ID = ThreadId.make("thread-claude-resume");

/** A private native transcript with three Cafe prompts and a nonassistant leaf. */
function makeRewindHarness(options?: Pick<ClaudeAdapterLiveOptions, "forkNativeSession">) {
  const homePath = realpathSync(mkdtempSync(path.join(os.tmpdir(), "claude-rewind-home-")));
  const cwd = path.join(homePath, "workspace");
  mkdirSync(cwd, { mode: 0o700 });
  const sessionId = "71000000-0000-4000-8000-000000000001";
  const first = TurnId.make("71000000-0000-4000-8000-000000000002");
  const second = TurnId.make("71000000-0000-4000-8000-000000000003");
  const third = TurnId.make("71000000-0000-4000-8000-000000000004");
  const answer = "71000000-0000-4000-8000-000000000005";
  const retainedAttachment = "71000000-0000-4000-8000-000000000006";
  const toolUse = "71000000-0000-4000-8000-000000000008";
  const toolResult = "71000000-0000-4000-8000-000000000009";
  const steer = "71000000-0000-4000-8000-000000000010";
  const entries: SessionStoreEntry[] = [
    {
      type: "user",
      uuid: first,
      parentUuid: null,
      sessionId,
      isSidechain: false,
      message: { role: "user", content: "first prompt" },
    },
    {
      type: "assistant",
      uuid: answer,
      parentUuid: first,
      sessionId,
      isSidechain: false,
      message: { role: "assistant", content: [{ type: "text", text: "first answer" }] },
    },
    {
      type: "user",
      uuid: second,
      parentUuid: answer,
      sessionId,
      isSidechain: false,
      message: { role: "user", content: "second prompt" },
    },
    {
      type: "assistant",
      uuid: toolUse,
      parentUuid: second,
      sessionId,
      isSidechain: false,
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "retained-tool", name: "Read", input: {} }],
      },
    },
    {
      type: "user",
      uuid: toolResult,
      parentUuid: toolUse,
      sessionId,
      isSidechain: false,
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "retained-tool", content: "kept tool result" },
        ],
      },
    },
    {
      type: "user",
      uuid: steer,
      parentUuid: toolResult,
      sessionId,
      isSidechain: false,
      message: { role: "user", content: "kept in-turn steer" },
    },
    {
      type: "attachment",
      uuid: retainedAttachment,
      parentUuid: steer,
      sessionId,
      isSidechain: false,
      attachment: { type: "structured_output", data: { answer: "kept structure" } },
    },
    {
      type: "user",
      uuid: third,
      parentUuid: retainedAttachment,
      sessionId,
      isSidechain: false,
      message: { role: "user", content: "third prompt must disappear" },
    },
  ];
  const projectDirectory = claudeProjectDirectoryForTest(homePath, cwd);
  mkdirSync(projectDirectory, { recursive: true, mode: 0o700 });
  const sourcePath = path.join(projectDirectory, `${sessionId}.jsonl`);
  const contents = `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
  writeFileSync(sourcePath, contents, { mode: 0o600 });
  const harness = makeHarness({
    newQueryPerSession: true,
    environment: {},
    cwd,
    claudeConfig: { homePath },
    ...options,
  });
  return {
    ...harness,
    homePath,
    cwd,
    sessionId,
    first,
    second,
    third,
    sourcePath,
    projectDirectory,
    contents,
  };
}

describe("ClaudeAdapterLive", () => {
  it.effect(
    "appends Cafe capabilities and selected-server custom instructions without altering user input",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const directory = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "claude-instructions-",
        });
        const harness = makeHarness({
          environment: {},
          cwd: directory,
          baseDir: directory,
          claudeConfig: { homePath: directory },
          newQueryPerSession: true,
        });
        yield* Effect.gen(function* () {
          const { systemPromptPath } = yield* ServerConfig;
          yield* fileSystem.writeFileString(systemPromptPath, "  Be concise.\nUse metric units.  ");
          const adapter = yield* ClaudeAdapter;
          const start = {
            threadId: THREAD_ID,
            cwd: directory,
            additionalDirectories: [path.join(directory, "charts")],
            runtimeMode: "approval-required" as const,
          };
          yield* adapter.startSession(start);
          const first = harness.createInputs[0]!;
          const prompt = first.options.systemPrompt;
          if (typeof prompt !== "object" || Array.isArray(prompt) || prompt?.type !== "preset")
            throw new Error("Expected Claude's native preset append");
          assert.equal(prompt.preset, "claude_code");
          assert.include(prompt.append!, "<app-context>");
          assert.include(prompt.append!, encodeProviderJsonString(directory));
          assert.include(prompt.append!, encodeProviderJsonString(path.join(directory, "charts")));
          assert.include(prompt.append!, "authenticated remote viewers");
          assert.include(
            prompt.append!,
            "<user-instructions>\nBe concise.\nUse metric units.\n</user-instructions>",
          );
          assert.equal(prompt.snapshot, undefined);
          assert.deepEqual(first.options.settingSources, ["user", "project", "local"]);
          assert.equal(first.options.permissionMode, "default");
          assert.equal(first.options.allowDangerouslySkipPermissions, undefined);
          yield* adapter.sendTurn({ threadId: THREAD_ID, input: "Show the chart." });
          assert.equal(yield* Effect.promise(() => readFirstPromptText(first)), "Show the chart.");
          yield* fileSystem.writeFileString(systemPromptPath, "Use short paragraphs.");
          assert.notInclude(prompt.append!, "Use short paragraphs.");
          yield* adapter.stopSession(THREAD_ID);
          yield* adapter.startSession(start);
          const next = harness.createInputs[1]!.options.systemPrompt;
          if (typeof next !== "object" || Array.isArray(next) || next?.type !== "preset")
            throw new Error("Expected Claude's native preset append");
          assert.include(next.append!, "Use short paragraphs.");
          assert.notInclude(next.append!, "Use metric units.");
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps Cafe image guidance when custom instructions are missing or blank", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "claude-empty-instructions-",
      });
      const harness = makeHarness({
        environment: {},
        baseDir: directory,
        cwd: directory,
        newQueryPerSession: true,
      });
      yield* Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const { systemPromptPath } = yield* ServerConfig;
        for (const contents of [undefined, " \n\t "]) {
          if (contents !== undefined) yield* fileSystem.writeFileString(systemPromptPath, contents);
          yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "approval-required" });
          const prompt = harness.getLastCreateQueryInput()!.options.systemPrompt;
          if (typeof prompt !== "object" || Array.isArray(prompt) || prompt?.type !== "preset")
            throw new Error("Expected Claude's native preset append");
          assert.include(prompt.append!, "![Description](/absolute/path/to/image.png)");
          assert.notInclude(prompt.append!, "<user-instructions>");
          yield* adapter.stopSession(THREAD_ID);
        }
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("preserves a healthy query and sanitizes unreadable custom-instruction failures", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "claude-instruction-failure-",
      });
      const harness = makeHarness({ environment: {}, baseDir: directory, cwd: directory });
      yield* Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const { systemPromptPath } = yield* ServerConfig;
        const start = { threadId: THREAD_ID, runtimeMode: "approval-required" as const };
        yield* adapter.startSession(start);
        // A directory is a conclusive read failure on every supported host,
        // without changing real permissions or provider profiles.
        yield* fileSystem.makeDirectory(systemPromptPath);
        const failure = yield* adapter.startSession(start).pipe(Effect.flip);
        assert.equal(failure._tag, "ProviderAdapterProcessError");
        if (failure._tag === "ProviderAdapterProcessError")
          assert.equal(failure.detail, "Could not read custom instructions.");
        assert.notInclude(encodeProviderJsonString(failure), directory);
        assert.equal(harness.createInputs.length, 1);
        assert.equal(harness.query.closeCalls, 0);
        assert.equal((yield* adapter.listSessions()).length, 1);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "admits only established primary session quota and strips every report before logs/events",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "claude-quota-" });
        const nativeEvents: unknown[] = [];
        const harness = makeHarness({
          environment: {},
          cwd: directory,
          baseDir: directory,
          claudeConfig: { homePath: directory },
          nativeEventLogger: {
            filePath: "memory://passive-quota",
            write: (event) => {
              nativeEvents.push(event);
              return Effect.void;
            },
            close: () => Effect.void,
          },
        });
        yield* Effect.gen(function* () {
          const adapter = yield* ClaudeAdapter;
          const events: ProviderRuntimeEvent[] = [];
          const initialized = yield* Deferred.make<void>();
          yield* Stream.runForEach(adapter.streamEvents, (event) =>
            Effect.gen(function* () {
              events.push(event);
              if (event.type === "session.configured" && event.raw?.method === "claude/system/init")
                yield* Deferred.succeed(initialized, undefined);
            }),
          ).pipe(Effect.forkScoped);
          const secret = "private-quota-session-total-must-not-persist";
          const raw = (percent: number) => ({
            session: { total_cost_usd: secret },
            privateIdentity: secret,
            rate_limits: {
              limits: [
                {
                  kind: "weekly_all",
                  group: "weekly",
                  percent,
                  resets_at: null,
                  severity: "normal",
                  is_active: true,
                  private: secret,
                },
              ],
            },
          });
          const report = (
            session_id: string,
            percent: number,
            parent_tool_use_id: string | null = null,
          ) =>
            ({
              type: "assistant",
              session_id,
              parent_tool_use_id,
              uuid: `quota-${percent}`,
              message: {
                role: "assistant",
                content: [{ type: "text", text: "ordinary /usage text" }],
              },
              usage_report: raw(percent),
            }) as unknown as SDKMessage;
          yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "full-access" });
          harness.query.emit(report("pre-init", 99));
          yield* TestClock.adjust(100);
          assert.equal((yield* adapter.listSessions())[0]?.quotaReport, undefined);
          assert.equal(
            events.some(
              (event) => event.type === "thread.started" || event.type === "turn.started",
            ),
            false,
          );
          harness.query.emit({
            type: "system",
            subtype: "init",
            session_id: "native-quota",
            uuid: "init-quota",
            capabilities: [],
          } as unknown as SDKMessage);
          yield* Deferred.await(initialized);
          harness.query.emit(report("native-quota", 1));
          harness.query.emit(report("native-quota", 2));
          harness.query.emit(report("native-quota", 3));
          yield* TestClock.adjust(100);
          assert.equal(
            (yield* adapter.listSessions())[0]?.quotaReport?.meters?.[0]?.usedPercent,
            3,
          );
          const invalidations = events.filter(
            (event) => event.type === "session.configured" && event.payload.quotaReportChanged,
          );
          assert.lengthOf(invalidations, 1);
          assert.deepEqual(invalidations[0]?.payload, { config: {}, quotaReportChanged: true });
          harness.query.emit(report("foreign-native", 88));
          harness.query.emit(report("native-quota", 77, "subagent-tool"));
          yield* TestClock.adjust(100);
          assert.equal(
            (yield* adapter.listSessions())[0]?.quotaReport?.meters?.[0]?.usedPercent,
            3,
          );
          assert.deepEqual(
            events
              .filter((event) => event.type === "thread.started")
              .map((event) =>
                event.type === "thread.started" ? event.payload.providerThreadId : undefined,
              ),
            ["native-quota"],
          );
          assert.equal(
            events.some((event) => event.type === "turn.started"),
            false,
          );
          assert.equal(encodeProviderJsonString(nativeEvents).includes(secret), false);
          assert.equal(encodeProviderJsonString(events).includes(secret), false);
          assert.equal(encodeProviderJsonString(nativeEvents).includes("usage_report"), false);
          assert.equal(encodeProviderJsonString(events).includes("claude-session"), false);
          assert.equal(harness.createInputs.length, 1);
          assert.lengthOf(harness.query.interruptCalls, 0);
          assert.equal(harness.query.closeCalls, 0);
        }).pipe(Effect.scoped, Effect.provide(harness.layer));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "replaces malformed quota levels and clears them on reset, rebind and query replacement",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const directory = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "claude-quota-reset-",
        });
        const harness = makeHarness({
          newQueryPerSession: true,
          environment: {},
          cwd: directory,
          baseDir: directory,
          claudeConfig: { homePath: directory },
        });
        yield* Effect.gen(function* () {
          const adapter = yield* ClaudeAdapter;
          yield* Stream.runDrain(adapter.streamEvents).pipe(Effect.forkScoped);
          yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "full-access" });
          const init = (session_id: string) =>
            harness.query.emit({
              type: "system",
              subtype: "init",
              session_id,
              uuid: "quota-init",
              capabilities: [],
            } as unknown as SDKMessage);
          const report = (rate_limits: unknown, session_id = "native-quota") =>
            harness.query.emit({
              type: "assistant",
              session_id,
              uuid: "quota-message",
              parent_tool_use_id: null,
              message: { role: "assistant", content: [] },
              usage_report: { rate_limits },
            } as unknown as SDKMessage);
          init("native-quota");
          yield* TestClock.adjust(100);
          report({ limits: [] });
          yield* TestClock.adjust(100);
          assert.deepEqual((yield* adapter.listSessions())[0]?.quotaReport?.meters, []);
          report({
            limits: [
              {
                kind: "weekly_all",
                group: "weekly",
                percent: NaN,
                resets_at: null,
                severity: "normal",
                is_active: true,
              },
            ],
          });
          yield* TestClock.adjust(100);
          assert.equal((yield* adapter.listSessions())[0]?.quotaReport?.meters, null);
          report({ limits: [] });
          yield* TestClock.adjust(100);
          harness.query.emit({
            type: "conversation_reset",
            session_id: "native-quota",
            new_conversation_id: "00000000-0000-4000-8000-000000000123",
          } as unknown as SDKMessage);
          yield* TestClock.adjust(100);
          assert.equal((yield* adapter.listSessions())[0]?.quotaReport, undefined);
          report({ limits: [] });
          yield* TestClock.adjust(100);
          init("replacement-native");
          yield* TestClock.adjust(100);
          assert.equal((yield* adapter.listSessions())[0]?.quotaReport, undefined);
          report({ limits: [] }, "replacement-native");
          yield* TestClock.adjust(100);
          assert.deepEqual((yield* adapter.listSessions())[0]?.quotaReport?.meters, []);
          yield* adapter.stopSession(THREAD_ID);
          yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "full-access" });
          yield* TestClock.adjust(100);
          assert.equal((yield* adapter.listSessions())[0]?.quotaReport, undefined);
          assert.equal(harness.createInputs.length, 2);
        }).pipe(Effect.scoped, Effect.provide(harness.layer));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "retains ordinary user-requested usage text without duplicating report accounting",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const directory = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "claude-usage-text-",
        });
        const harness = makeHarness({
          environment: {},
          cwd: directory,
          baseDir: directory,
          claudeConfig: { homePath: directory },
        });
        yield* Effect.gen(function* () {
          const adapter = yield* ClaudeAdapter;
          const events: ProviderRuntimeEvent[] = [];
          yield* Stream.runForEach(adapter.streamEvents, (event) =>
            Effect.sync(() => {
              events.push(event);
            }),
          ).pipe(Effect.forkScoped);
          yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "full-access" });
          harness.query.emit({
            type: "system",
            subtype: "init",
            session_id: "native-usage-text",
            uuid: "init",
            capabilities: [],
          } as unknown as SDKMessage);
          yield* TestClock.adjust(100);
          yield* adapter.sendTurn({ threadId: THREAD_ID, input: "/usage" });
          harness.query.emit({
            type: "assistant",
            session_id: "native-usage-text",
            uuid: "usage-text",
            parent_tool_use_id: null,
            message: {
              id: "usage-native-message",
              role: "assistant",
              content: [{ type: "text", text: "ordinary /usage text" }],
            },
            usage_report: { session: { total_cost_usd: 12345 }, rate_limits: { limits: [] } },
          } as unknown as SDKMessage);
          yield* TestClock.adjust(100);
          assert.ok(
            events.some(
              (event) =>
                event.type === "content.delta" && event.payload.delta === "ordinary /usage text",
            ),
          );
          assert.lengthOf(
            events.filter((event) => event.type === "turn.started"),
            1,
          );
          assert.lengthOf(
            events.filter((event) => event.type === "thread.usage-accounting.updated"),
            0,
          );
          assert.equal(encodeProviderJsonString(events).includes("usage_report"), false);
          assert.equal(encodeProviderJsonString(events).includes("12345"), false);
          assert.deepEqual((yield* adapter.listSessions())[0]?.quotaReport?.meters, []);
        }).pipe(Effect.scoped, Effect.provide(harness.layer));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("revokes quota metadata even when the exact query close is inconclusive", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "claude-quota-close-",
      });
      const harness = makeHarness({
        environment: {},
        cwd: directory,
        baseDir: directory,
        claudeConfig: { homePath: directory },
      });
      yield* Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const events: ProviderRuntimeEvent[] = [];
        yield* Stream.runForEach(adapter.streamEvents, (event) =>
          Effect.sync(() => {
            events.push(event);
          }),
        ).pipe(Effect.forkScoped);
        yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "full-access" });
        harness.query.emit({
          type: "system",
          subtype: "init",
          session_id: "quota-close-native",
          uuid: "init",
          capabilities: [],
        } as unknown as SDKMessage);
        yield* TestClock.adjust(100);
        harness.query.emit({
          type: "assistant",
          session_id: "quota-close-native",
          uuid: "quota",
          parent_tool_use_id: null,
          message: { role: "assistant", content: [] },
          usage_report: { rate_limits: { limits: [] } },
        } as unknown as SDKMessage);
        yield* TestClock.adjust(100);
        assert.deepEqual((yield* adapter.listSessions())[0]?.quotaReport?.meters, []);
        harness.query.closeFailure = new Error("synthetic close refused");
        yield* adapter.stopSession(THREAD_ID);
        yield* TestClock.adjust(100);
        const retained = (yield* adapter.listSessions())[0];
        assert.equal(retained?.status, "error");
        assert.equal(retained?.quotaReport, undefined);
        assert.lengthOf(
          events.filter(
            (event) => event.type === "session.configured" && event.payload.quotaReportChanged,
          ),
          2,
        );
        // A failed close still keeps native ownership fenced. Recovery uses the
        // existing exact-query cleanup, never a replacement inspection child.
        assert.equal(harness.createInputs.length, 1);
        harness.query.closeFailure = undefined;
        yield* adapter.stopSession(THREAD_ID);
        assert.deepEqual(yield* adapter.listSessions(), []);
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "replaces live commands after add/remove/rename and rejects foreign-session pushes without rebinding",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const initialized = yield* Deferred.make<void>();
        const catalogs: unknown[] = [];
        const nativeThreads: string[] = [];
        yield* Stream.runForEach(adapter.streamEvents, (event) =>
          Effect.gen(function* () {
            if (event.type === "session.configured" && event.raw?.method === "claude/system/init")
              yield* Deferred.succeed(initialized, undefined);
            if (event.type === "session.configured" && event.payload.commandCatalogChanged) {
              catalogs.push(event);
              assert.deepEqual(event.payload, { config: {}, commandCatalogChanged: true });
            }
            if (event.type === "thread.started" && event.payload.providerThreadId !== undefined)
              nativeThreads.push(event.payload.providerThreadId);
          }),
        ).pipe(Effect.forkScoped);
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
        });
        harness.query.emit({
          type: "system",
          subtype: "init",
          session_id: "native-commands",
          uuid: "init-commands",
          capabilities: [],
        } as unknown as SDKMessage);
        yield* Deferred.await(initialized);
        const push = (names: string[], session = "native-commands") =>
          harness.query.emit({
            type: "system",
            subtype: "commands_changed",
            session_id: session,
            uuid: "commands-change",
            commands: names.map((name) => ({ name, description: name, argumentHint: "" })),
          } as unknown as SDKMessage);
        push(["first"]);
        push(["first", "second"]);
        push(["renamed"]);
        yield* TestClock.adjust(100);
        assert.deepEqual(
          (yield* adapter.listSessions())[0]?.commandCatalog?.commands.map(
            (command) => command.name,
          ),
          ["renamed"],
        );
        assert.lengthOf(catalogs, 1);
        push(["foreign"], "unrelated-native-session");
        yield* TestClock.adjust(100);
        const afterForeign = (yield* adapter.listSessions())[0];
        assert.deepEqual(
          afterForeign?.commandCatalog?.commands.map((command) => command.name),
          ["renamed"],
        );
        assert.deepEqual(nativeThreads, ["native-commands"]);
        push([]);
        yield* TestClock.adjust(100);
        assert.deepEqual((yield* adapter.listSessions())[0]?.commandCatalog, {
          status: "empty",
          commands: [],
        });
        assert.equal(harness.createInputs.length, 1);
        assert.lengthOf(harness.query.interruptCalls, 0);
        assert.equal(harness.query.closeCalls, 0);
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    },
  );

  it.effect("retains repeated pre-init changes and fences a slower initialization catalog", () => {
    const harness = makeHarness();
    let resolveInitial!: (value: unknown) => void;
    harness.query.supportedCommands = () =>
      new Promise((resolve) => {
        resolveInitial = resolve;
      });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const initialized = yield* Deferred.make<void>();
      yield* Stream.runForEach(adapter.streamEvents, (event) =>
        event.type === "session.configured" && event.raw?.method === "claude/system/init"
          ? Deferred.succeed(initialized, undefined)
          : Effect.void,
      ).pipe(Effect.forkScoped);
      for (const name of ["old", "plugin:Current"])
        harness.query.emit({
          type: "system",
          subtype: "commands_changed",
          session_id: "preinit-native",
          uuid: name,
          commands: [{ name, description: "", argumentHint: "" }],
        } as unknown as SDKMessage);
      // Include frames already buffered before the stream fiber is started.
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      yield* TestClock.adjust(100);
      assert.equal((yield* adapter.listSessions())[0]?.commandCatalog?.status, "unavailable");
      harness.query.emit({
        type: "system",
        subtype: "commands_changed",
        session_id: "x".repeat(1025),
        uuid: "oversized-session",
        commands: [{ name: "must-not-replace-pending" }],
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "init",
        session_id: "preinit-native",
        uuid: "init",
        capabilities: [],
      } as unknown as SDKMessage);
      yield* Deferred.await(initialized);
      resolveInitial([{ name: "stale-init", description: "", argumentHint: "" }]);
      yield* TestClock.adjust(100);
      assert.deepEqual(
        (yield* adapter.listSessions())[0]?.commandCatalog?.commands.map((command) => command.name),
        ["plugin:Current"],
      );
    }).pipe(Effect.scoped, Effect.provide(harness.layer));
  });

  it.effect(
    "bounds failing/slow initialization without blocking the session or restoring an old query",
    () => {
      const harness = makeHarness({ newQueryPerSession: true });
      let resolveInitial!: (value: unknown) => void;
      harness.query.supportedCommands = () =>
        new Promise((resolve) => {
          resolveInitial = resolve;
        });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
        });
        assert.equal((yield* adapter.listSessions())[0]?.status, "ready");
        yield* TestClock.adjust(8_100);
        assert.deepEqual((yield* adapter.listSessions())[0]?.commandCatalog, {
          status: "unavailable",
          commands: [],
        });
        yield* adapter.stopSession(THREAD_ID);
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
        });
        resolveInitial([{ name: "old-query-private-command" }]);
        yield* TestClock.adjust(100);
        assert.deepEqual((yield* adapter.listSessions())[0]?.commandCatalog, {
          status: "unavailable",
          commands: [],
        });
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    },
  );

  for (const terminal of ["task_updated", "task_notification"] as const) {
    it.effect(`retains inspected background Bash identity and failure through ${terminal}`, () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const collected = yield* adapter.streamEvents.pipe(
          Stream.takeUntil((event) => event.type === "turn.completed"),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "approval-required" });
        const turn = yield* adapter.sendTurn({
          threadId: THREAD_ID,
          input: "Inspect background work",
        });
        const sessionId = "sdk-background-command";
        const base = makeClaudeResponseLimitAssistant({ sessionId, text: "Inspecting." });
        harness.query.emit(base);
        const emit = (event: unknown, uuid: string) =>
          harness.query.emit({
            type: "stream_event",
            session_id: sessionId,
            parent_tool_use_id: null,
            uuid,
            event,
          } as unknown as SDKMessage);
        emit(
          {
            type: "message_start",
            message: { ...base.message, id: "api-background-command", content: [] },
          },
          "background-message",
        );
        emit(
          {
            type: "content_block_start",
            index: 0,
            content_block: {
              type: "tool_use",
              id: "background-bash",
              name: "Bash",
              input: {
                command: "rg auth fixture",
                description: "Search for the auth file",
                run_in_background: true,
              },
            },
          },
          "background-tool",
        );
        const taskBase = {
          type: "system",
          task_id: "native-background-task",
          tool_use_id: "background-bash",
          session_id: sessionId,
        };
        harness.query.emit({
          ...taskBase,
          subtype: "task_started",
          task_type: "local_bash",
          description: "Search for the auth file",
          uuid: "background-start",
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "user",
          session_id: sessionId,
          parent_tool_use_id: null,
          uuid: "background-placeholder",
          tool_use_result: { detachedToolCall: true },
          message: {
            role: "user",
            content: [
              { type: "tool_result", tool_use_id: "background-bash", content: "Still running" },
            ],
          },
        } as unknown as SDKMessage);
        harness.query.emit({
          ...taskBase,
          subtype: "task_progress",
          description: "Search for the auth file",
          summary: "Checking fixture paths",
          uuid: "background-progress",
        } as unknown as SDKMessage);
        const failure =
          terminal === "task_updated"
            ? {
                ...taskBase,
                subtype: terminal,
                patch: { status: "failed", summary: "Search for the auth file" },
                uuid: "background-terminal",
              }
            : {
                ...taskBase,
                subtype: terminal,
                status: "failed",
                summary: "Search for the auth file",
                output_file: "",
                uuid: "background-terminal",
              };
        harness.query.emit(failure as unknown as SDKMessage);
        harness.query.emit(failure as unknown as SDKMessage);
        harness.query.emit(makeSuccessfulClaudeResult(sessionId));
        const events = Array.from(yield* Fiber.join(collected));
        const tools = events.filter(
          (event) =>
            (event.type === "item.started" ||
              event.type === "item.updated" ||
              event.type === "item.completed") &&
            event.itemId === "background-bash",
        );
        assert.equal(tools.length, 4);
        for (const tool of tools) {
          assert.equal(tool.turnId, turn.turnId);
          if (
            tool.type !== "item.started" &&
            tool.type !== "item.updated" &&
            tool.type !== "item.completed"
          )
            continue;
          const data = tool.payload.data as Record<string, unknown>;
          assert.equal(data.commandInspectionVersion, 1);
          assert.deepEqual(data.input, {
            command: "rg auth fixture",
            description: "Search for the auth file",
          });
          assert.equal(data.output, undefined);
          assert.equal(data.startedAt, tools[0]?.createdAt);
        }
        const completion = tools.at(-1);
        assert.equal(completion?.type, "item.completed");
        if (completion?.type === "item.completed")
          assert.equal(completion.payload.status, "failed");
        const tasks = events.filter(
          (event) =>
            event.type === "task.started" ||
            event.type === "task.progress" ||
            event.type === "task.completed",
        );
        assert.deepEqual(
          tasks.map((event) => event.type),
          ["task.started", "task.progress", "task.completed", "task.completed"],
        );
        for (const task of tasks)
          assert.equal(task.providerRefs?.providerItemId, "background-bash");
      }).pipe(Effect.provide(harness.layer));
    });
  }

  for (const toolName of ["WebFetch", "WebSearch", "mcp__test__lookup"]) {
    it.effect(
      `retains detached ${toolName} through response boundaries and settles the original item exactly once`,
      () => {
        const harness = makeHarness({
          nativeVersion: "2.1.287",
          subagentConcurrencySupported: true,
          environment: {},
        });
        return Effect.gen(function* () {
          const adapter = yield* ClaudeAdapter;
          const events: ProviderRuntimeEvent[] = [];
          const started = yield* Deferred.make<void>();
          const boundary = yield* Deferred.make<void>();
          const settled = yield* Deferred.make<void>();
          yield* Stream.runForEach(adapter.streamEvents, (event) =>
            Effect.gen(function* () {
              events.push(event);
              if (event.type === "item.started" && event.itemId === "detached-tool")
                yield* Deferred.succeed(started, undefined);
              if (event.type === "turn.completed") yield* Deferred.succeed(boundary, undefined);
              if (event.type === "item.completed" && event.itemId === "detached-tool")
                yield* Deferred.succeed(settled, undefined);
            }),
          ).pipe(Effect.forkChild);
          yield* adapter.startSession({
            threadId: THREAD_ID,
            runtimeMode: "approval-required",
            maxConcurrentSubagents: 8,
          });
          const first = yield* adapter.sendTurn({ threadId: THREAD_ID, input: "look up" });
          const prompt = yield* Effect.promise(() =>
            readFirstPromptMessage(harness.getLastCreateQueryInput()),
          );
          harness.query.emit({
            type: "stream_event",
            session_id: "synthetic",
            parent_tool_use_id: null,
            uuid: "tool-start",
            event: {
              type: "content_block_start",
              index: 0,
              content_block: {
                type: "tool_use",
                id: "detached-tool",
                name: toolName,
                input: { query: "safe" },
              },
            },
          } as unknown as SDKMessage);
          yield* Deferred.await(started);
          if (toolName !== "WebFetch") {
            harness.query.emit({
              type: "system",
              subtype: "task_started",
              task_id: "native-detached",
              tool_use_id: "detached-tool",
              task_type: "local_bash",
              description: "Detached lookup",
              session_id: "synthetic",
              uuid: "00000000-0000-4000-8000-000000000010",
            } as SDKMessage);
          }
          harness.query.emit({
            type: "user",
            session_id: "synthetic",
            parent_tool_use_id: null,
            uuid: "detached-placeholder",
            tool_use_result: { detachedToolCall: true },
            message: {
              role: "user",
              content: [
                { type: "tool_result", tool_use_id: "detached-tool", content: "Still running" },
              ],
            },
          } as unknown as SDKMessage);
          harness.query.emit({
            ...makeSuccessfulClaudeResult("synthetic"),
            user_message_uuid: prompt?.uuid,
          } as SDKMessage);
          yield* Deferred.await(boundary);
          assert.equal(
            events.filter(
              (event) => event.type === "item.completed" && event.itemId === "detached-tool",
            ).length,
            0,
          );
          assert.equal(
            (yield* adapter
              .startSession({
                threadId: THREAD_ID,
                runtimeMode: "approval-required",
                maxConcurrentSubagents: 4,
                requireIdleForSubagentLimitChange: true,
              })
              .pipe(Effect.result))._tag,
            "Failure",
          );
          assert.equal(harness.query.closeCalls, 0);
          assert.equal(harness.query.waitForExitCalls, 0);
          yield* adapter.sendTurn({ threadId: THREAD_ID, input: "next response" });
          // A new response reuses stream index zero but must not replace the old
          // tool identity or attach its eventual output to this new Cafe turn.
          harness.query.emit({
            type: "stream_event",
            session_id: "synthetic",
            parent_tool_use_id: null,
            uuid: "new-tool-start",
            event: {
              type: "content_block_start",
              index: 0,
              content_block: { type: "tool_use", id: "new-tool", name: "Read", input: {} },
            },
          } as unknown as SDKMessage);
          const late =
            toolName === "WebSearch"
              ? ({
                  type: "system",
                  subtype: "task_notification",
                  task_id: "native-detached",
                  tool_use_id: "detached-tool",
                  status: "completed",
                  summary: "Actual output",
                  output_file: "",
                  session_id: "synthetic",
                  uuid: "00000000-0000-4000-8000-000000000011",
                } as SDKMessage)
              : toolName === "mcp__test__lookup"
                ? ({
                    type: "system",
                    subtype: "task_updated",
                    task_id: "native-detached",
                    patch: {
                      status: "completed",
                      tool_use_id: "detached-tool",
                      summary: "Actual output",
                    },
                    session_id: "synthetic",
                    uuid: "00000000-0000-4000-8000-000000000012",
                  } as unknown as SDKMessage)
                : ({
                    type: "user",
                    session_id: "synthetic",
                    parent_tool_use_id: null,
                    uuid: "late-result",
                    message: {
                      role: "user",
                      content: [
                        {
                          type: "tool_result",
                          tool_use_id: "detached-tool",
                          content: "Actual output",
                        },
                      ],
                    },
                  } as unknown as SDKMessage);
          harness.query.emit(late);
          yield* Deferred.await(settled);
          harness.query.emit(late);
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          const completions = events.filter(
            (event) => event.type === "item.completed" && event.itemId === "detached-tool",
          );
          assert.equal(completions.length, 1);
          assert.equal(completions[0]?.turnId, first.turnId);
          assert.equal(
            events.some((event) => event.type === "item.completed" && event.itemId === "new-tool"),
            false,
          );
          assert.equal(new Set(events.map((event) => event.eventId)).size, events.length);
        }).pipe(Effect.provide(harness.layer));
      },
    );
  }
  it.effect("preserves explicit Claude delivery priority and human UUID correlation", () => {
    const harness = makeHarness({ nativeVersion: "2.1.287", environment: {} });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "approval-required" });
      const turn = yield* adapter.sendTurn({
        threadId: THREAD_ID,
        input: "first",
      });
      const executing = yield* adapter.streamEvents.pipe(
        Stream.filter((event) => event.type === "item.started"),
        Stream.runHead,
        Effect.forkChild,
      );
      harness.query.emit({
        type: "stream_event",
        session_id: "synthetic",
        parent_tool_use_id: null,
        uuid: "tool-start",
        event: {
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id: "busy-tool", name: "WebSearch", input: {} },
        },
      } as unknown as SDKMessage);
      yield* Fiber.join(executing);
      for (const priority of ["now", "next", "later"] as const) {
        yield* adapter.steerTurn({
          threadId: THREAD_ID,
          expectedTurnId: turn.turnId,
          input: `follow up ${priority}`,
          deliveryPriority: priority,
        });
      }
      const messages = yield* Effect.promise(() =>
        readPromptMessages(harness.getLastCreateQueryInput(), 4),
      );
      assert.deepEqual(
        messages.map((message) => message.priority),
        [undefined, "now", "next", "later"],
      );
      assert.deepEqual(messages[0]?.origin, { kind: "human" });
      assert.equal(new Set(messages.map((message) => message.uuid)).size, 4);
      assert.deepEqual(harness.query.interruptCalls, []);
      assert.equal(harness.createInputs[0]?.options.perTaskStopAffordance, undefined);
    }).pipe(Effect.provide(harness.layer));
  });

  for (const priority of [undefined, "now"] as const) {
    const boundaries =
      priority === undefined
        ? ([
            "unchanged",
            "completed",
            "completed-current-root",
            "replaced",
            "ended",
            "pending-result",
            "pending-delta",
          ] as const)
        : ([
            "unchanged",
            "completed",
            "replaced",
            "ended",
            "failed",
            "pending-result",
            "pending-lifecycle-completed",
            "pending-lifecycle-cancelled",
            "pending-lifecycle-discarded",
            "pending-delta",
          ] as const);
    for (const boundary of boundaries) {
      it.effect(
        `rechecks ${priority === undefined ? "ordinary delivery" : `${priority} priority`} after attachment preparation with ${boundary} query`,
        () =>
          Effect.gen(function* () {
            const fileSystem = yield* FileSystem.FileSystem;
            const baseDir = yield* fileSystem.makeTempDirectoryScoped({
              prefix: "claude-priority-admission-",
            });
            const readingAttachment = yield* Deferred.make<void>();
            const releaseAttachment = yield* Deferred.make<void>();
            const loggingMessage = yield* Deferred.make<void>();
            const releaseLogger = yield* Deferred.make<void>();
            const attachment = {
              type: "image" as const,
              id: "thread-claude-1-12345678-1234-1234-1234-123456789abc",
              name: "fixture.png",
              mimeType: "image/png",
              sizeBytes: 4,
            };
            const pendingNativeFrame = boundary.startsWith("pending-");
            const harness = makeHarness({
              nativeVersion: "2.1.287",
              environment: {},
              cwd: baseDir,
              baseDir,
              newQueryPerSession: true,
              readAttachmentFile: (target) =>
                Effect.gen(function* () {
                  assert.equal(path.basename(target), attachmentRelativePath(attachment));
                  yield* Deferred.succeed(readingAttachment, undefined);
                  yield* Deferred.await(releaseAttachment);
                  return Uint8Array.from([1, 2, 3, 4]);
                }),
              ...(pendingNativeFrame
                ? {
                    nativeEventLogger: {
                      filePath: "memory://priority-boundary-fixture",
                      write: () =>
                        Deferred.succeed(loggingMessage, undefined).pipe(
                          Effect.andThen(Deferred.await(releaseLogger)),
                        ),
                      close: () => Effect.void,
                    },
                  }
                : {}),
            });
            yield* Effect.gen(function* () {
              const adapter = yield* ClaudeAdapter;
              const session = yield* adapter.startSession({
                threadId: THREAD_ID,
                runtimeMode: "approval-required",
              });
              const turn = yield* adapter.sendTurn({ threadId: THREAD_ID, input: "first" });
              const originalInput = harness.getLastCreateQueryInput();
              assert.ok(originalInput);
              const iterator = originalInput!.prompt[Symbol.asyncIterator]();
              const first = yield* Effect.promise(() => iterator.next());
              assert.equal(first.done, false);
              assert.equal(promptMessageText(first.value), "first");
              assert.equal(first.value?.priority, undefined);
              // Keep the SDK consumer waiting before admission. A stale prompt
              // cannot be hidden by shutting the queue down after the assertion.
              const nextPrompt = yield* Effect.promise(() => iterator.next()).pipe(
                Effect.forkChild,
              );
              const completed = yield* Deferred.make<void>();
              const exited = yield* Deferred.make<void>();
              yield* adapter.streamEvents.pipe(
                Stream.runForEach((event) => {
                  if (event.type === "turn.completed")
                    return Deferred.succeed(completed, undefined);
                  if (event.type === "session.exited") return Deferred.succeed(exited, undefined);
                  return Effect.void;
                }),
                Effect.forkChild,
              );
              const pendingSteer = yield* adapter
                .steerTurn({
                  threadId: THREAD_ID,
                  expectedTurnId: turn.turnId,
                  ...(priority !== undefined
                    ? {
                        expectedPrioritySession: {
                          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
                          subagentRuntimeId: session.subagentRuntimeId ?? null,
                          activeTurnId: turn.turnId,
                        },
                        deliveryPriority: priority,
                      }
                    : {}),
                  input: "must stay bound to first turn",
                  attachments: [attachment],
                })
                .pipe(Effect.result, Effect.forkChild);
              yield* Deferred.await(readingAttachment);

              if (boundary === "completed-current-root") {
                // Unlike the uninitialized/uncorrelated completion negative,
                // this exact primary owner successfully consumed the actual
                // original input while attachment preparation was suspended.
                emitWorkflowFixtureInit(harness.query, "2.1.321", "synthetic-priority", [
                  "msg_lifecycle_v1",
                ]);
                harness.query.emit({
                  ...makeSuccessfulClaudeResult("synthetic-priority"),
                  user_message_uuid: first.value!.uuid,
                });
                yield* Deferred.await(completed);
                assert.equal((yield* adapter.listSessions())[0]?.status, "ready");
              } else if (boundary === "completed" || boundary === "pending-result") {
                harness.query.emit(makeSuccessfulClaudeResult("synthetic-priority"));
                if (boundary === "completed") {
                  yield* Deferred.await(completed);
                }
              } else if (boundary === "replaced") {
                yield* adapter.stopSession(THREAD_ID);
                const replacement = yield* adapter.startSession({
                  threadId: THREAD_ID,
                  runtimeMode: "approval-required",
                });
                assert.notEqual(replacement.subagentRuntimeId, session.subagentRuntimeId);
                yield* adapter.sendTurn({ threadId: THREAD_ID, input: "replacement work" });
              } else if (boundary === "ended" || boundary === "failed") {
                if (boundary === "ended") harness.query.finish();
                else harness.query.fail(new Error("Synthetic iterator failure"));
                yield* Deferred.await(exited);
              } else if (boundary.startsWith("pending-lifecycle-")) {
                harness.query.emit({
                  type: "command_lifecycle",
                  command_uuid: first.value!.uuid,
                  state: boundary.slice("pending-lifecycle-".length),
                  session_id: "synthetic-priority",
                } as unknown as SDKMessage);
              } else if (boundary === "pending-delta") {
                harness.query.emit({
                  type: "stream_event",
                  session_id: "synthetic-priority",
                  parent_tool_use_id: null,
                  uuid: "00000000-0000-4000-8000-000000000995",
                  event: {
                    type: "content_block_delta",
                    index: 0,
                    delta: { type: "text_delta", text: "ordinary output" },
                  },
                } as SDKMessage);
              }
              if (pendingNativeFrame) yield* Deferred.await(loggingMessage);
              yield* Deferred.succeed(releaseAttachment, undefined);
              const result = yield* Fiber.join(pendingSteer);
              const accepted =
                boundary === "unchanged" ||
                boundary === "pending-delta" ||
                (priority === undefined &&
                  (boundary === "pending-result" || boundary === "completed-current-root"));
              assert.equal(result._tag, accepted ? "Success" : "Failure");
              if (priority === undefined && !accepted && result._tag === "Failure") {
                assert.equal(
                  "remoteErrorTag" in result.failure ? result.failure.remoteErrorTag : undefined,
                  "claude-steer-not-submitted",
                );
              }

              if (accepted) {
                const delivered = yield* Fiber.join(nextPrompt);
                assert.equal(delivered.done, false);
                assert.equal(delivered.value?.priority, priority);
                assert.equal(promptMessageText(delivered.value), "must stay bound to first turn");
                if (boundary === "completed-current-root" && result._tag === "Success") {
                  assert.notEqual(result.success.turnId, turn.turnId);
                  assert.equal(delivered.value?.uuid, result.success.turnId);
                  assert.deepEqual(delivered.value?.message.content, [
                    { type: "text", text: "must stay bound to first turn" },
                    {
                      type: "image",
                      source: {
                        type: "base64",
                        media_type: "image/png",
                        data: "AQIDBA==",
                      },
                    },
                  ]);
                  assert.equal(harness.getLastCreateQueryInput(), originalInput);
                  assert.equal(
                    (yield* adapter.listSessions())[0]?.activeTurnId,
                    result.success.turnId,
                  );
                  assert.deepEqual(harness.query.interruptCalls, []);
                }
              } else if (boundary === "replaced") {
                assert.equal((yield* Fiber.join(nextPrompt)).done, true);
                const replacementPrompt = yield* Effect.promise(() =>
                  readFirstPromptMessage(harness.getLastCreateQueryInput()),
                );
                assert.equal(promptMessageText(replacementPrompt), "replacement work");
                assert.equal(replacementPrompt?.priority, undefined);
              } else if (boundary === "ended" || boundary === "failed") {
                assert.equal((yield* Fiber.join(nextPrompt)).done, true);
                assert.deepEqual(yield* adapter.listSessions(), []);
              } else {
                yield* Deferred.succeed(releaseLogger, undefined);
                if (boundary === "pending-result") yield* Deferred.await(completed);
                // A legitimate unprioritized control prompt proves the waiting
                // SDK iterator did not receive the rejected priority message.
                if (boundary.startsWith("pending-lifecycle-")) {
                  yield* adapter.steerTurn({
                    threadId: THREAD_ID,
                    expectedTurnId: turn.turnId,
                    input: "legitimate control prompt",
                  });
                } else {
                  yield* adapter.sendTurn({
                    threadId: THREAD_ID,
                    input: "legitimate control prompt",
                  });
                }
                const delivered = yield* Fiber.join(nextPrompt);
                assert.equal(delivered.done, false);
                assert.equal(promptMessageText(delivered.value), "legitimate control prompt");
                assert.equal(delivered.value?.priority, undefined);
              }
              yield* Deferred.succeed(releaseLogger, undefined);
              assert.equal(harness.createInputs.length, boundary === "replaced" ? 2 : 1);
            }).pipe(Effect.provide(harness.layer));
          }).pipe(Effect.provide(NodeServices.layer)),
      );
    }
  }

  it.effect(
    "rejects unqualified or scheduled priorities before queue admission and preserves synthetic provenance",
    () => {
      const harness = makeHarness({ environment: {} });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "approval-required" });
        for (const input of [
          { deliveryPriority: "now" as const },
          { deliveryPriority: "later" as const, inputOrigin: "scheduled" as const },
        ]) {
          assert.equal(
            (yield* adapter
              .sendTurn({ threadId: THREAD_ID, input: "denied", ...input })
              .pipe(Effect.result))._tag,
            "Failure",
          );
        }
        yield* adapter.sendTurn({
          threadId: THREAD_ID,
          input: "scheduled",
          inputOrigin: "scheduled",
        });
        const message = yield* Effect.promise(() =>
          readFirstPromptMessage(harness.getLastCreateQueryInput()),
        );
        assert.equal(message?.priority, undefined);
        assert.equal(message?.origin, undefined);
        assert.equal(message?.isSynthetic, true);
        assert.equal(harness.query.setModelCalls.length, 0);
      }).pipe(Effect.provide(harness.layer));
    },
  );
  it.effect(
    "binds task stop/background to exact chat account generation and task incarnation without completing siblings",
    () => {
      const harness = makeHarness({ nativeVersion: "2.1.287", environment: {} });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          runtimeMode: "approval-required",
        });
        const turn = yield* adapter.sendTurn({ threadId: THREAD_ID, input: "work" });
        const observed = yield* adapter.streamEvents.pipe(
          Stream.filter((event) => event.type === "task.started"),
          Stream.runHead,
          Effect.forkChild,
        );
        harness.query.emit({
          type: "system",
          subtype: "task_started",
          task_id: "native-task",
          tool_use_id: "distinct-tool",
          task_type: "local_agent",
          description: "Worker",
          session_id: "synthetic",
          uuid: "00000000-0000-4000-8000-000000000001",
        } as SDKMessage);
        const event = yield* Fiber.join(observed);
        assert.equal(event._tag, "Some");
        if (event._tag !== "Some" || event.value.type !== "task.started")
          throw new Error("Expected task start");
        const capability = event.value.payload.subagent?.taskControl;
        assert.ok(capability);
        assert.ok(session.subagentRuntimeId);
        const input = {
          threadId: THREAD_ID,
          turnId: turn.turnId,
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          runtimeId: session.subagentRuntimeId!,
          taskId: "native-task",
          taskGeneration: capability!.taskGeneration,
          action: "stop" as const,
        };
        for (const forged of [
          { ...input, taskGeneration: "00000000-0000-4000-8000-000000000000" },
          { ...input, providerInstanceId: ProviderInstanceId.make("different-account") },
          { ...input, turnId: TurnId.make("different-turn") },
          { ...input, taskId: "distinct-tool" },
        ]) {
          assert.equal((yield* adapter.controlTask!(forged).pipe(Effect.result))._tag, "Failure");
        }
        assert.deepEqual(harness.query.stopTaskCalls, []);
        assert.deepEqual(yield* adapter.controlTask!({ ...input, action: "background" }), {
          status: "accepted",
        });
        assert.deepEqual(harness.query.backgroundTaskCalls, ["distinct-tool"]);
        assert.deepEqual(yield* adapter.controlTask!(input), { status: "accepted" });
        assert.deepEqual(harness.query.stopTaskCalls, ["native-task"]);
        assert.equal((yield* adapter.listSessions())[0]?.status, "running");
        assert.deepEqual(harness.query.interruptCalls, []);
        const ended = yield* adapter.streamEvents.pipe(
          Stream.filter((value) => value.type === "task.completed"),
          Stream.runHead,
          Effect.forkChild,
        );
        harness.query.emit({
          type: "system",
          subtype: "task_notification",
          task_id: "native-task",
          tool_use_id: "distinct-tool",
          status: "stopped",
          summary: "Stopped",
          output_file: "",
          session_id: "synthetic",
          uuid: "00000000-0000-4000-8000-000000000002",
        } as SDKMessage);
        yield* Fiber.join(ended);
        assert.deepEqual(yield* adapter.controlTask!(input), { status: "already-terminal" });
        assert.deepEqual(harness.query.stopTaskCalls, ["native-task"]);
        const restarted = yield* adapter.streamEvents.pipe(
          Stream.filter((value) => value.type === "task.started"),
          Stream.runHead,
          Effect.forkChild,
        );
        // This task-id reuse deliberately omits a tool id. No old alias may
        // supply background authority for the new incarnation.
        harness.query.emit({
          type: "system",
          subtype: "task_started",
          task_id: "native-task",
          task_type: "local_agent",
          description: "New worker",
          session_id: "synthetic",
          uuid: "00000000-0000-4000-8000-000000000003",
        } as SDKMessage);
        const newStart = yield* Fiber.join(restarted);
        assert.equal(newStart._tag, "Some");
        if (newStart._tag !== "Some" || newStart.value.type !== "task.started")
          throw new Error("Expected restarted task");
        assert.notEqual(
          newStart.value.payload.subagent?.taskControl?.taskGeneration,
          input.taskGeneration,
        );
        assert.equal(newStart.value.payload.subagent?.taskControl?.canBackground, false);
        assert.equal((yield* adapter.controlTask!(input).pipe(Effect.result))._tag, "Failure");
        const staleIgnored = yield* adapter.streamEvents.pipe(
          Stream.filter((value) => value.type === "runtime.warning"),
          Stream.runHead,
          Effect.forkChild,
        );
        harness.query.emit({
          type: "system",
          subtype: "task_notification",
          task_id: "native-task",
          tool_use_id: "distinct-tool",
          status: "stopped",
          ambient: true,
          summary: "Old worker stopped",
          output_file: "",
          session_id: "synthetic",
          uuid: "00000000-0000-4000-8000-000000000004",
        } as SDKMessage);
        yield* Fiber.join(staleIgnored);
        const omittedIgnored = yield* adapter.streamEvents.pipe(
          Stream.filter((value) => value.type === "runtime.warning"),
          Stream.runHead,
          Effect.forkChild,
        );
        harness.query.emit({
          type: "system",
          subtype: "task_updated",
          task_id: "native-task",
          patch: { status: "completed" },
          session_id: "synthetic",
          uuid: "late-unqualified-update",
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "system",
          subtype: "task_notification",
          task_id: "native-task",
          status: "completed",
          summary: "Ambiguous old worker",
          output_file: "",
          session_id: "synthetic",
          uuid: "00000000-0000-4000-8000-000000000014",
        } as SDKMessage);
        yield* Fiber.join(omittedIgnored);
        assert.deepEqual(
          yield* adapter.controlTask!({
            ...input,
            taskGeneration: newStart.value.payload.subagent!.taskControl!.taskGeneration,
          }),
          { status: "accepted" },
        );
        assert.deepEqual(harness.query.stopTaskCalls, ["native-task", "native-task"]);
      }).pipe(Effect.provide(harness.layer));
    },
  );
  it.effect("preserves delivery priorities while an exact tool approval remains pending", () => {
    const harness = makeHarness({ nativeVersion: "2.1.287", environment: {} });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "approval-required" });
      const first = yield* adapter.sendTurn({ threadId: THREAD_ID, input: "first" });
      const opened = yield* adapter.streamEvents.pipe(
        Stream.filter((event) => event.type === "request.opened"),
        Stream.runHead,
        Effect.forkChild,
      );
      let permissionSettled = false;
      const permission = harness.getLastCreateQueryInput()!.options.canUseTool!(
        "Bash",
        { command: "pwd" },
        {
          signal: new AbortController().signal,
          toolUseID: "pending-tool",
          requestId: "pending-approval",
        },
      ).then((result) => {
        permissionSettled = true;
        return result;
      });
      const approval = yield* Fiber.join(opened);
      assert.ok(
        approval._tag === "Some" &&
          approval.value.type === "request.opened" &&
          approval.value.requestId,
      );
      for (const priority of ["now", "next", "later"] as const) {
        yield* adapter.steerTurn({
          threadId: THREAD_ID,
          expectedTurnId: first.turnId,
          input: `during approval ${priority}`,
          deliveryPriority: priority,
        });
      }
      const prompts = yield* Effect.promise(() =>
        readPromptMessages(harness.getLastCreateQueryInput(), 4),
      );
      assert.deepEqual(
        prompts.map((message) => message.priority),
        [undefined, "now", "next", "later"],
      );
      assert.equal(new Set(prompts.map((message) => message.uuid)).size, 4);
      assert.equal(permissionSettled, false);
      assert.deepEqual(harness.query.interruptCalls, []);
      if (approval._tag === "Some" && approval.value.requestId) {
        yield* adapter.respondToRequest(
          THREAD_ID,
          ApprovalRequestId.make(approval.value.requestId),
          "decline",
        );
      }
      assert.equal((yield* Effect.promise(() => permission))?.behavior, "deny");
    }).pipe(Effect.provide(harness.layer));
  });
  for (const taskType of ["local_bash", "mcp_task"] as const) {
    it.effect(
      `publishes background-only foreground controls and stop-only native ${taskType} controls`,
      () => {
        const harness = makeHarness({
          nativeVersion: taskType === "mcp_task" ? "2.1.321" : "2.1.287",
          environment: {},
        });
        return Effect.gen(function* () {
          const adapter = yield* ClaudeAdapter;
          const session = yield* adapter.startSession({
            threadId: THREAD_ID,
            runtimeMode: "approval-required",
          });
          const turn = yield* adapter.sendTurn({ threadId: THREAD_ID, input: "fetch" });
          const item = yield* adapter.streamEvents.pipe(
            Stream.filter((event) => event.type === "item.started"),
            Stream.runHead,
            Effect.forkChild,
          );
          harness.query.emit({
            type: "stream_event",
            session_id: "synthetic",
            parent_tool_use_id: null,
            uuid: "tool-start",
            event: {
              type: "content_block_start",
              index: 0,
              content_block: {
                type: "tool_use",
                id: "raw-fetch",
                name: taskType === "mcp_task" ? "mcp__reports__fetch" : "WebFetch",
                input: {},
              },
            },
          } as unknown as SDKMessage);
          const itemEvent = yield* Fiber.join(item);
          if (itemEvent._tag !== "Some" || itemEvent.value.type !== "item.started")
            throw new Error("Missing foreground item");
          const reference = itemEvent.value.payload.individualTaskControl!;
          assert.ok(reference);
          assert.equal(reference.capability.canStop, false);
          assert.equal(reference.capability.canBackground, true);
          assert.notEqual(reference.taskId, "raw-fetch");
          const input = {
            threadId: THREAD_ID,
            turnId: turn.turnId,
            providerInstanceId: ProviderInstanceId.make("claudeAgent"),
            runtimeId: session.subagentRuntimeId!,
            taskId: reference.taskId,
            taskGeneration: reference.capability.taskGeneration,
          };
          assert.equal(
            (yield* adapter.controlTask!({ ...input, action: "stop" }).pipe(Effect.result))._tag,
            "Failure",
          );
          assert.deepEqual(yield* adapter.controlTask!({ ...input, action: "background" }), {
            status: "accepted",
          });
          assert.deepEqual(harness.query.backgroundTaskCalls, ["raw-fetch"]);
          const task = yield* adapter.streamEvents.pipe(
            Stream.filter((event) => event.type === "task.started"),
            Stream.runHead,
            Effect.forkChild,
          );
          harness.query.emit({
            type: "system",
            subtype: "task_started",
            task_id: "native-fetch",
            tool_use_id: "raw-fetch",
            task_type: taskType,
            // The SDK only promises this Boolean on local_agent/local_bash.
            // An MCP task must already be backgrounded when it omits the field.
            ...(taskType === "local_bash" ? { is_backgrounded: true } : {}),
            description: "Fetch running",
            session_id: "synthetic",
            uuid: "00000000-0000-4000-8000-000000000005",
          } as unknown as SDKMessage);
          const taskEvent = yield* Fiber.join(task);
          if (taskEvent._tag !== "Some" || taskEvent.value.type !== "task.started")
            throw new Error("Missing native task");
          assert.equal(taskEvent.value.payload.subagent, undefined);
          const native = taskEvent.value.payload.individualTaskControl!;
          assert.ok(native.capability.canStop);
          assert.equal(native.capability.canBackground, false);
          const progress = yield* adapter.streamEvents.pipe(
            Stream.filter((event) => event.type === "task.progress"),
            Stream.runHead,
            Effect.forkChild,
          );
          harness.query.emit({
            type: "system",
            subtype: "task_progress",
            task_id: "native-fetch",
            tool_use_id: "raw-fetch",
            description: "Fetch running",
            summary: "Reading the requested result.",
            usage: { total_tokens: 0, tool_uses: 1, duration_ms: 1_200 },
            session_id: "synthetic",
            uuid: "00000000-0000-4000-8000-000000000006",
          } as unknown as SDKMessage);
          const progressEvent = yield* Fiber.join(progress);
          if (progressEvent._tag !== "Some" || progressEvent.value.type !== "task.progress")
            throw new Error("Missing native task progress");
          assert.equal(progressEvent.value.payload.subagent, undefined);
          assert.equal(progressEvent.value.payload.summary, "Reading the requested result.");
          assert.deepEqual(progressEvent.value.payload.individualTaskControl, native);
          assert.deepEqual(
            yield* adapter.controlTask!({
              ...input,
              taskId: native.taskId,
              taskGeneration: native.capability.taskGeneration,
              action: "background",
            }),
            { status: "not-foreground" },
          );
          assert.deepEqual(yield* adapter.controlTask!({ ...input, action: "background" }), {
            status: "not-foreground",
          });
          assert.deepEqual(harness.query.backgroundTaskCalls, ["raw-fetch"]);
          assert.deepEqual(
            yield* adapter.controlTask!({
              ...input,
              taskId: native.taskId,
              taskGeneration: native.capability.taskGeneration,
              action: "stop",
            }),
            { status: "accepted" },
          );
          assert.deepEqual(harness.query.stopTaskCalls, ["native-fetch"]);
          assert.deepEqual(harness.query.interruptCalls, []);
          assert.equal((yield* adapter.listSessions())[0]?.status, "running");
        }).pipe(Effect.provide(harness.layer));
      },
    );
  }
  it.effect(
    "keeps ordinary task liveness uncertain after unresolved binding eviction even when every retained task ends",
    () => {
      const harness = makeHarness({ subagentConcurrencySupported: true, environment: {} });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: THREAD_ID,
          runtimeMode: "full-access",
          maxConcurrentSubagents: 8,
        });
        const done = yield* Deferred.make<void>();
        yield* adapter.streamEvents.pipe(
          Stream.runForEach((event) =>
            event.type === "task.completed" && event.payload.taskId === "native-4096"
              ? Deferred.succeed(done, undefined)
              : Effect.void,
          ),
          Effect.forkChild,
        );
        for (let index = 0; index < 4097; index++)
          harness.query.emit({
            type: "system",
            subtype: "task_started",
            task_id: `native-${index}`,
            task_type: "local_bash",
            description: "Ordinary task",
            session_id: "synthetic",
            uuid: "00000000-0000-4000-8000-000000000020",
          } as SDKMessage);
        for (let index = 1; index < 4097; index++)
          harness.query.emit({
            type: "system",
            subtype: "task_notification",
            task_id: `native-${index}`,
            status: "completed",
            summary: "Done",
            output_file: "",
            session_id: "synthetic",
            uuid: "00000000-0000-4000-8000-000000000021",
          } as SDKMessage);
        yield* Deferred.await(done);
        assert.equal(
          (yield* adapter
            .startSession({
              threadId: THREAD_ID,
              runtimeMode: "full-access",
              maxConcurrentSubagents: 4,
              requireIdleForSubagentLimitChange: true,
            })
            .pipe(Effect.result))._tag,
          "Failure",
        );
        assert.equal(harness.query.closeCalls, 0);
        assert.equal(harness.query.waitForExitCalls, 0);
      }).pipe(Effect.provide(harness.layer));
    },
  );
  for (const configuredInstance of [undefined, ProviderInstanceId.make("claude-work-account")]) {
    it.effect(
      `injects same-chat scheduling for ${configuredInstance ?? "the default account"}`,
      () => {
        const harness = makeHarness({
          environment: {},
          // Exercise both protocol generations at the adapter's existing
          // account-binding boundary without adding duplicate fixture cases.
          nativeVersion: configuredInstance ? "2.1.326" : "2.1.325",
          ...(configuredInstance ? { instanceId: configuredInstance } : {}),
        });
        return Effect.gen(function* () {
          const lifecycle: string[] = [];
          let managementDisposed = false;
          const management = {
            name: "cafe-code-fixture",
            launch: configuredInstance
              ? {
                  command: path.join(process.cwd(), "inert-cafe-mcp-bridge"),
                  args: ["cafe-code", "synthetic-private-connection.json"],
                  env: {},
                }
              : {
                  command: process.execPath,
                  args: [path.join(process.cwd(), "inert-management.mjs")],
                  env: { ELECTRON_RUN_AS_NODE: "1" },
                },
            dispose: Effect.sync(() => {
              managementDisposed = true;
            }),
          };
          const managerSpy = vi
            .spyOn(ManagementMcp, "makeManagementMcpSession")
            .mockReturnValue(Effect.succeed(management));
          yield* Effect.addFinalizer(() => Effect.sync(() => managerSpy.mockRestore()));
          const releaseBroker = installSchedulingSessionBroker({
            bind: async (binding) => {
              assert.deepEqual(binding, {
                threadId: THREAD_ID,
                providerInstanceId: configuredInstance ?? ProviderInstanceId.make("claudeAgent"),
                provider: "claudeAgent",
              });
              lifecycle.push("bound");
              let disposed = false;
              return {
                name: "cafe-scheduling",
                launch: {
                  command: process.execPath,
                  args: [path.join(process.cwd(), "synthetic-scheduling-bridge.mjs")],
                  env: { CAFE_CODE_SCHEDULING_CONNECTION_FILE: "synthetic-private-connection" },
                },
                activate: async () => {
                  lifecycle.push("active");
                },
                dispose: async () => {
                  if (!disposed) lifecycle.push("disposed");
                  disposed = true;
                },
              };
            },
          });
          yield* Effect.addFinalizer(() => Effect.sync(releaseBroker));
          const adapter = yield* ClaudeAdapter;
          yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "approval-required" });
          const queryOptions = harness.createInputs[0]!.options;
          assert.deepEqual(lifecycle, ["bound", "active"]);
          assert.deepEqual(managerSpy.mock.calls[0]?.[0], {
            threadId: THREAD_ID,
            providerInstanceId: configuredInstance ?? ProviderInstanceId.make("claudeAgent"),
          });
          assert.deepEqual(queryOptions.mcpServers, {
            [management.name]: { type: "stdio", ...management.launch },
            "cafe-scheduling": {
              type: "stdio",
              command: process.execPath,
              args: [path.join(process.cwd(), "synthetic-scheduling-bridge.mjs")],
              env: { CAFE_CODE_SCHEDULING_CONNECTION_FILE: "synthetic-private-connection" },
              alwaysLoad: true,
            },
          });
          const prompt = queryOptions.systemPrompt;
          assert.ok(prompt && typeof prompt === "object" && "append" in prompt);
          assert.include(prompt.append ?? "", "search for Cafe management tools");
          assert.deepEqual(queryOptions.settingSources, ["user", "project", "local"]);
          assert.equal(queryOptions.mcpServersDelivery, configuredInstance ? "initialize" : "argv");
          assert.equal(queryOptions.strictMcpConfig, undefined);
          assert.equal(queryOptions.allowedTools, undefined);
          assert.equal(queryOptions.permissionMode, "default");
          assert.equal(queryOptions.allowDangerouslySkipPermissions, undefined);
          yield* adapter.stopSession(THREAD_ID);
          yield* adapter.stopAll();
          assert.deepEqual(lifecycle, ["bound", "active", "disposed"]);
          assert.equal(managementDisposed, true);
        }).pipe(Effect.provide(harness.layer));
      },
    );
  }

  for (const { available, runtimeMode, configuredInstance } of [
    { available: true, runtimeMode: "full-access" as const, configuredInstance: undefined },
    {
      available: false,
      runtimeMode: "full-access" as const,
      configuredInstance: ProviderInstanceId.make("claude-visual-account"),
    },
    { available: true, runtimeMode: "approval-required" as const, configuredInstance: undefined },
  ]) {
    it.effect(
      `preserves Claude prompt and ${runtimeMode} policy with visualization ${available ? "available" : "unavailable"} for ${configuredInstance ?? "the default account"}`,
      () =>
        Effect.gen(function* () {
          // All account/config paths and the query are fixture-owned. No SDK
          // process, provider credentials or persisted MCP profile is involved.
          const fileSystem = yield* FileSystem.FileSystem;
          const directory = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "claude-visual-instructions-",
          });
          const harness = makeHarness({
            environment: {},
            cwd: directory,
            baseDir: directory,
            claudeConfig: { homePath: directory },
            ...(configuredInstance ? { instanceId: configuredInstance } : {}),
          });
          yield* Effect.gen(function* () {
            const instance = configuredInstance ?? ProviderInstanceId.make("claudeAgent");
            const enabled = available && runtimeMode === "full-access";
            const name = `cafe-visualizations-${"a".repeat(22)}`;
            const visualLaunch = {
              command: process.execPath,
              args: [path.join(directory, "synthetic-visualization-bridge.mjs")],
              env: { ELECTRON_RUN_AS_NODE: "1" },
            };
            const schedulingLaunch = {
              command: process.execPath,
              args: [path.join(directory, "synthetic-scheduling-bridge.mjs")],
              env: {
                CAFE_CODE_SCHEDULING_CONNECTION_FILE: path.join(
                  directory,
                  "private-connection.json",
                ),
              },
            };
            const lifecycle: string[] = [];
            const releaseScheduling = installSchedulingSessionBroker({
              bind: async () => ({
                name: "cafe-scheduling",
                launch: schedulingLaunch,
                activate: async () => {
                  lifecycle.push("scheduling-active");
                },
                dispose: async () => {
                  lifecycle.push("scheduling-disposed");
                },
              }),
            });
            yield* Effect.addFinalizer(() => Effect.sync(releaseScheduling));
            const releaseVisualization = installVisualizationSessionRuntime({
              bind: async (binding) => {
                assert.deepEqual(binding, {
                  threadId: THREAD_ID,
                  providerInstanceId: instance,
                  provider: "claudeAgent",
                  runtimeMode,
                });
                lifecycle.push("visualization-bound");
                if (!available) return undefined;
                return {
                  name,
                  launch: visualLaunch,
                  authority: {
                    threadId: THREAD_ID,
                    providerInstanceId: instance,
                    sessionGeneration: VisualizationGenerationId.make(
                      "00000000-0000-4000-8000-000000000001",
                    ),
                    runtimeGeneration: VisualizationGenerationId.make(
                      "00000000-0000-4000-8000-000000000002",
                    ),
                    tokenDigest: "0".repeat(64),
                    serverName: name,
                  },
                  activate: async () => {
                    lifecycle.push("visualization-active");
                  },
                  dispose: async () => {
                    lifecycle.push("visualization-disposed");
                  },
                  claimNativeCompletion: async () => {
                    throw new Error("No native completion exists in this request fixture.");
                  },
                };
              },
              authorize: async () => {
                throw new Error("No HTTP authority exists in this request fixture.");
              },
              close: async () => {
                throw new Error("The fixture owns only its installed broker lifetime.");
              },
            });
            yield* Effect.addFinalizer(() => Effect.sync(releaseVisualization));
            const adapter = yield* ClaudeAdapter;
            const { systemPromptPath, secretsDir } = yield* ServerConfig;
            yield* fileSystem.writeFileString(
              systemPromptPath,
              "Preserve fixture custom instructions.",
            );
            yield* adapter.startSession({
              threadId: THREAD_ID,
              runtimeMode,
              interactionMode: "plan",
            });
            assert.equal(harness.createInputs.length, 1);
            const options = harness.createInputs[0]!.options;
            assert.ok(
              options.systemPrompt &&
                typeof options.systemPrompt === "object" &&
                "type" in options.systemPrompt &&
                options.systemPrompt.type === "preset",
            );
            const runner = inspectSecretRunnerInstructions(options.systemPrompt.append);
            assert.deepEqual(
              { ...options.systemPrompt, append: runner.withoutRunner },
              {
                type: "preset",
                preset: "claude_code",
                append: buildCafeInstructions({
                  cwd: directory,
                  customInstructions: "Preserve fixture custom instructions.",
                }),
              },
            );
            assert.deepEqual(
              yield* Effect.promise(() => readSecretRunnerConnection(runner.connectionPath)),
              { version: 1, threadId: THREAD_ID, secretsDir: path.resolve(secretsDir) },
            );
            assert.ok(options.hooks?.PreToolUse?.[0]?.hooks[0]);
            assert.ok(options.hooks?.PostToolUse?.[0]?.hooks[0]);
            const refresh = options.hooks?.SessionStart?.[0]?.hooks[0];
            assert.ok(refresh);
            assert.ok(options.hooks?.UserPromptSubmit?.[0]?.hooks[0]);
            const resumeEvent = {
              hook_event_name: "SessionStart" as const,
              source: "resume" as const,
              session_id: "native-resumed-secret-session",
              transcript_path: "synthetic-transcript",
              cwd: directory,
            };
            const refreshContext = yield* Effect.promise(() =>
              refresh(resumeEvent, undefined, { signal: new AbortController().signal }),
            );
            assert.ok("hookSpecificOutput" in refreshContext);
            assert.ok(refreshContext.hookSpecificOutput?.hookEventName === "SessionStart");
            assert.equal(
              inspectSecretRunnerInstructions(refreshContext.hookSpecificOutput.additionalContext)
                .connectionPath,
              runner.connectionPath,
            );
            assert.deepEqual(options.mcpServers, {
              "cafe-scheduling": { type: "stdio", ...schedulingLaunch, alwaysLoad: true },
              ...(enabled ? { [name]: { type: "stdio", ...visualLaunch, alwaysLoad: true } } : {}),
            });
            assert.deepEqual(options.settingSources, ["user", "project", "local"]);
            assert.equal(options.env?.CLAUDE_CONFIG_DIR, path.join(directory, ".claude"));
            assert.equal(options.strictMcpConfig, undefined);
            assert.equal(options.allowedTools, undefined);
            assert.equal(options.permissionMode, "plan");
            assert.equal(
              options.allowDangerouslySkipPermissions,
              runtimeMode === "full-access" ? true : undefined,
            );
            if (!enabled)
              assert.equal(
                encodeProviderJsonString(options).includes("preview_visualization"),
                false,
              );
            assert.deepEqual(lifecycle, [
              "scheduling-active",
              ...(runtimeMode === "full-access" ? ["visualization-bound"] : []),
              ...(enabled ? ["visualization-active"] : []),
            ]);
            yield* adapter.stopSession(THREAD_ID);
            assert.deepEqual(
              yield* Effect.promise(() =>
                refresh(resumeEvent, undefined, { signal: new AbortController().signal }),
              ),
              {},
            );
            yield* adapter.stopAll();
            assert.equal(yield* fileSystem.exists(runner.connectionPath), false);
            assert.equal(
              lifecycle.filter((entry) => entry === "visualization-disposed").length,
              enabled ? 1 : 0,
            );
            assert.equal(lifecycle.filter((entry) => entry === "scheduling-disposed").length, 1);
          }).pipe(Effect.scoped, Effect.provide(harness.layer));
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  }

  it.effect("revokes scheduling when Claude query creation fails", () => {
    const harness = makeHarness({
      environment: {},
      createQueryError: new Error("synthetic failure"),
    });
    return Effect.gen(function* () {
      let disposed = false;
      const releaseBroker = installSchedulingSessionBroker({
        bind: async () => ({
          name: "cafe-scheduling",
          launch: { command: process.execPath, args: [], env: {} },
          activate: async () => {},
          dispose: async () => {
            disposed = true;
          },
        }),
      });
      yield* Effect.addFinalizer(() => Effect.sync(releaseBroker));
      const adapter = yield* ClaudeAdapter;
      const failed = yield* adapter
        .startSession({
          threadId: THREAD_ID,
          runtimeMode: "approval-required",
        })
        .pipe(Effect.exit);
      assert.equal(failed._tag, "Failure");
      assert.isTrue(disposed);
      assert.deepEqual(yield* adapter.listSessions(), []);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("revokes scheduling without launching Claude after activation failure", () => {
    const harness = makeHarness({ environment: {} });
    return Effect.gen(function* () {
      let disposed = false;
      const releaseBroker = installSchedulingSessionBroker({
        bind: async () => ({
          name: "cafe-scheduling",
          launch: { command: process.execPath, args: [], env: {} },
          activate: async () => {
            throw new Error("private activation diagnostic");
          },
          dispose: async () => {
            disposed = true;
          },
        }),
      });
      yield* Effect.addFinalizer(() => Effect.sync(releaseBroker));
      const adapter = yield* ClaudeAdapter;
      const failure = yield* adapter
        .startSession({
          threadId: THREAD_ID,
          runtimeMode: "approval-required",
        })
        .pipe(Effect.flip);
      assert.equal(failure._tag, "ProviderAdapterProcessError");
      assert.notInclude(encodeProviderJsonString(failure), "private activation diagnostic");
      assert.equal(harness.createInputs.length, 0);
      assert.isTrue(disposed);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("still closes Claude if revoked scheduling file cleanup fails", () => {
    const harness = makeHarness({ environment: {} });
    return Effect.gen(function* () {
      let revoked = false;
      const releaseBroker = installSchedulingSessionBroker({
        bind: async () => ({
          name: "cafe-scheduling",
          launch: { command: process.execPath, args: [], env: {} },
          activate: async () => {},
          dispose: async () => {
            revoked = true;
            throw new Error("private cleanup diagnostic");
          },
        }),
      });
      yield* Effect.addFinalizer(() => Effect.sync(releaseBroker));
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "approval-required" });
      yield* adapter.stopSession(THREAD_ID);
      assert.isTrue(revoked);
      assert.equal(harness.query.closeCalls, 1);
      assert.deepEqual(yield* adapter.listSessions(), []);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect(
    "retires each Claude scheduling generation before replacement and on stream exit",
    () => {
      const harness = makeHarness({ environment: {}, newQueryPerSession: true });
      return Effect.gen(function* () {
        const lifecycle: string[] = [];
        let generation = 0;
        const releaseBroker = installSchedulingSessionBroker({
          bind: async () => {
            const id = ++generation;
            lifecycle.push(`bind:${id}`);
            let disposed = false;
            return {
              name: "cafe-scheduling",
              launch: { command: process.execPath, args: [], env: {} },
              activate: async () => {
                lifecycle.push(`activate:${id}`);
              },
              dispose: async () => {
                if (!disposed) lifecycle.push(`dispose:${id}`);
                disposed = true;
              },
            };
          },
        });
        yield* Effect.addFinalizer(() => Effect.sync(releaseBroker));
        const adapter = yield* ClaudeAdapter;
        const start = { threadId: THREAD_ID, runtimeMode: "approval-required" as const };
        yield* adapter.startSession(start);
        yield* adapter.startSession(start);
        assert.deepEqual(lifecycle, ["bind:1", "activate:1", "dispose:1", "bind:2", "activate:2"]);
        const exited = yield* adapter.streamEvents.pipe(
          Stream.filter((event) => event.type === "session.exited"),
          Stream.runHead,
          Effect.forkChild,
        );
        harness.queries[1]!.finish();
        yield* Fiber.join(exited);
        assert.deepEqual(lifecycle, [
          "bind:1",
          "activate:1",
          "dispose:1",
          "bind:2",
          "activate:2",
          "dispose:2",
        ]);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  for (const retainHistory of [false, true]) {
    it.effect(
      `handles a compacted-away checkpoint with ${retainHistory ? "explicit partial-rewind refusal" : "an empty baseline"}`,
      () => {
        const harness = makeRewindHarness();
        const compactBoundary = "71000000-0000-4000-8000-000000000011";
        const contents =
          [
            {
              type: "system",
              subtype: "compact_boundary",
              uuid: compactBoundary,
              parentUuid: null,
              sessionId: harness.sessionId,
              isSidechain: false,
              compactMetadata: { trigger: "auto", preTokens: 100 },
            },
            {
              type: "user",
              uuid: harness.third,
              parentUuid: compactBoundary,
              sessionId: harness.sessionId,
              isSidechain: false,
              message: { role: "user", content: "current compacted conversation" },
            },
          ]
            .map((entry) => JSON.stringify(entry))
            .join("\n") + "\n";
        writeFileSync(harness.sourcePath, contents);
        return Effect.gen(function* () {
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => rmSync(harness.homePath, { recursive: true, force: true })),
          );
          const adapter = yield* ClaudeAdapter;
          yield* adapter.startSession({
            threadId: THREAD_ID,
            runtimeMode: "approval-required",
            cwd: harness.cwd,
            resumeCursor: { resume: harness.sessionId, turnCount: 3 },
          });
          if (retainHistory) {
            const outcome = yield* adapter.prepareRollbackThread!(THREAD_ID, 2, {
              firstRemovedTurnId: harness.second,
              retainedTurnCount: 1,
            }).pipe(Effect.exit);
            assert.equal(outcome._tag, "Failure");
            assert.equal(harness.query.closeCalls, 0);
          } else {
            const candidate = yield* adapter.prepareRollbackThread!(THREAD_ID, 3, {
              firstRemovedTurnId: harness.first,
              retainedTurnCount: 0,
            });
            assert.equal(candidate.status, "closed");
            assert.isUndefined(candidate.resumeCursor);
          }
          assert.equal(readFileSync(harness.sourcePath, "utf8"), contents);
        }).pipe(Effect.provide(harness.layer));
      },
    );
  }

  it.effect(
    "prepares a closed exact native prefix and uses stable prompt lineage after restart",
    () => {
      const harness = makeRewindHarness();
      return Effect.gen(function* () {
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => rmSync(harness.homePath, { recursive: true, force: true })),
        );
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: THREAD_ID,
          runtimeMode: "approval-required",
          cwd: harness.cwd,
          resumeCursor: { resume: harness.sessionId, turnCount: 3 },
        });
        const candidate = yield* adapter.prepareRollbackThread!(THREAD_ID, 1, {
          firstRemovedTurnId: harness.third,
          retainedTurnCount: 2,
        });
        assert.equal(candidate.status, "closed");
        assert.equal(
          harness.createInputs.length,
          1,
          "preparation cannot launch a replacement query",
        );
        assert.equal(harness.query.waitForExitCalls, 1);
        assert.equal(readFileSync(harness.sourcePath, "utf8"), harness.contents);
        const cursor = candidate.resumeCursor as {
          resume: string;
          turnCount: number;
          rewindMessageIds: Record<string, string>;
        };
        assert.notEqual(cursor.resume, harness.sessionId);
        const retained = readFileSync(
          path.join(harness.projectDirectory, `${cursor.resume}.jsonl`),
          "utf8",
        );
        assert.include(retained, "kept structure");
        assert.include(retained, "kept in-turn steer");
        assert.include(retained, "kept tool result");
        assert.notInclude(retained, "third prompt must disappear");
        assert.isDefined(cursor.rewindMessageIds[harness.first]);
        assert.isDefined(cursor.rewindMessageIds[harness.second]);
        assert.isUndefined(cursor.rewindMessageIds[harness.third]);

        // This new runtime has no in-memory turn array: the committed cursor is
        // sufficient to bind an older original Cafe UUID through the SDK remap.
        yield* adapter.startSession({
          threadId: THREAD_ID,
          runtimeMode: "approval-required",
          cwd: harness.cwd,
          resumeCursor: candidate.resumeCursor,
        });
        const older = yield* adapter.prepareRollbackThread!(THREAD_ID, 1, {
          firstRemovedTurnId: harness.second,
          retainedTurnCount: 1,
        });
        const olderCursor = older.resumeCursor as {
          resume: string;
          rewindMessageIds: Record<string, string>;
        };
        const olderHistory = readFileSync(
          path.join(harness.projectDirectory, `${olderCursor.resume}.jsonl`),
          "utf8",
        );
        assert.include(olderHistory, "first answer");
        assert.notInclude(olderHistory, "second prompt");
        assert.notEqual(
          olderCursor.rewindMessageIds[harness.first],
          cursor.rewindMessageIds[harness.first],
        );
        yield* adapter.startSession({
          threadId: THREAD_ID,
          runtimeMode: "approval-required",
          cwd: harness.cwd,
          resumeCursor: older.resumeCursor,
        });
        yield* adapter.sendTurn({ threadId: THREAD_ID, input: "next prompt", attachments: [] });
        const resumed = harness.getLastCreateQueryInput()!;
        assert.equal(resumed.options.resume, olderCursor.resume);
        assert.isUndefined(resumed.options.resumeSessionAt);
        assert.equal(yield* Effect.promise(() => readFirstPromptText(resumed)), "next prompt");
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "keeps the retired generation fenced when the SDK refuses before candidate publication",
    () => {
      const harness = makeRewindHarness({
        forkNativeSession: async () => {
          throw new Error("Synthetic prepublication refusal");
        },
      });
      return Effect.gen(function* () {
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => rmSync(harness.homePath, { recursive: true, force: true })),
        );
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: THREAD_ID,
          runtimeMode: "approval-required",
          cwd: harness.cwd,
          resumeCursor: { resume: harness.sessionId, turnCount: 3 },
        });
        const outcome = yield* adapter.prepareRollbackThread!(THREAD_ID, 1, {
          firstRemovedTurnId: harness.third,
          retainedTurnCount: 2,
        }).pipe(Effect.flip);
        assert.equal(outcome._tag, "ProviderAdapterRewindOutcomeUnknownError");
        assert.equal(harness.query.waitForExitCalls, 1);
        assert.equal(harness.createInputs.length, 1);
        assert.equal(readFileSync(harness.sourcePath, "utf8"), harness.contents);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "rejects a path-shaped live session ID before reading or retiring a baseline rewind",
    () => {
      const harness = makeRewindHarness();
      const maliciousSessionId = "../outside-session";
      // Keep the adversarial target inside this private temporary fixture, but
      // outside the exact project directory. A missing/invalid file would make
      // the old vulnerable path refuse for an unrelated reason and hide the
      // missing live-SDK identity admission check.
      const outsidePath = path.resolve(harness.projectDirectory, `${maliciousSessionId}.jsonl`);
      assert.equal(path.dirname(outsidePath), path.dirname(harness.projectDirectory));
      writeFileSync(outsidePath, harness.contents, { mode: 0o600 });
      return Effect.gen(function* () {
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => rmSync(harness.homePath, { recursive: true, force: true })),
        );
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: THREAD_ID,
          runtimeMode: "approval-required",
          cwd: harness.cwd,
          resumeCursor: { resume: harness.sessionId, turnCount: 3 },
        });
        const observed = yield* adapter.streamEvents.pipe(
          Stream.filter((event) => event.type === "session.state.changed"),
          Stream.runHead,
          Effect.forkChild,
        );
        // Persisted cursors are UUID-checked separately. Reproduce the live
        // SDK path instead: its session_id may replace the in-memory identity.
        harness.query.emit({
          type: "system",
          subtype: "status",
          status: null,
          uuid: "71000000-0000-4000-8000-000000000012",
          session_id: maliciousSessionId,
        });
        yield* Fiber.join(observed);
        const sessions = yield* adapter.listSessions();
        assert.equal(
          (sessions[0]?.resumeCursor as { resume?: string } | undefined)?.resume,
          maliciousSessionId,
        );
        const result = yield* adapter.prepareRollbackThread!(THREAD_ID, 3, {
          firstRemovedTurnId: harness.first,
          retainedTurnCount: 0,
        }).pipe(Effect.flip);
        assert.instanceOf(result, ProviderAdapterValidationError);
        assert.equal(harness.query.closeCalls, 0);
        assert.equal(harness.query.waitForExitCalls, 0);
        assert.equal(harness.createInputs.length, 1);
        assert.isTrue(yield* adapter.hasSession(THREAD_ID));
        assert.equal(readFileSync(outsidePath, "utf8"), harness.contents);
        assert.equal(readFileSync(harness.sourcePath, "utf8"), harness.contents);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "prepares an empty baseline without inventing a native session or launching inference",
    () => {
      const harness = makeRewindHarness();
      return Effect.gen(function* () {
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => rmSync(harness.homePath, { recursive: true, force: true })),
        );
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: THREAD_ID,
          runtimeMode: "approval-required",
          cwd: harness.cwd,
          resumeCursor: { resume: harness.sessionId, turnCount: 3 },
        });
        const candidate = yield* adapter.prepareRollbackThread!(THREAD_ID, 3, {
          firstRemovedTurnId: harness.first,
          retainedTurnCount: 0,
        });
        assert.isUndefined(candidate.resumeCursor);
        assert.equal(candidate.status, "closed");
        assert.equal(harness.createInputs.length, 1);
        assert.equal(readFileSync(harness.sourcePath, "utf8"), harness.contents);
        // Only the next explicit user turn creates a fresh query. Clearing the
        // committed cursor must not recover the discarded native history or
        // broaden the user's original approval-required permission mode.
        yield* adapter.startSession({
          threadId: THREAD_ID,
          runtimeMode: "approval-required",
          cwd: harness.cwd,
          resumeCursor: candidate.resumeCursor,
        });
        yield* adapter.sendTurn({
          threadId: THREAD_ID,
          input: "fresh baseline input",
          attachments: [],
        });
        const fresh = harness.getLastCreateQueryInput()!;
        assert.isUndefined(fresh.options.resume);
        assert.isUndefined(fresh.options.resumeSessionAt);
        assert.equal(fresh.options.permissionMode, "default");
        assert.notEqual(fresh.options.allowDangerouslySkipPermissions, true);
        assert.equal(
          yield* Effect.promise(() => readFirstPromptText(fresh)),
          "fresh baseline input",
        );
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "refuses an unverifiable historical checkpoint before retiring the original query",
    () => {
      const harness = makeRewindHarness();
      return Effect.gen(function* () {
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => rmSync(harness.homePath, { recursive: true, force: true })),
        );
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: THREAD_ID,
          runtimeMode: "approval-required",
          cwd: harness.cwd,
          resumeCursor: { resume: harness.sessionId, turnCount: 3 },
        });
        const result = yield* adapter.prepareRollbackThread!(THREAD_ID, 1, {
          firstRemovedTurnId: TurnId.make("legacy-unbound-turn"),
          retainedTurnCount: 2,
        }).pipe(Effect.exit);
        assert.equal(result._tag, "Failure");
        assert.equal(harness.query.closeCalls, 0);
        assert.equal(readFileSync(harness.sourcePath, "utf8"), harness.contents);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  for (const scenario of ["unverified exit", "late transcript append"] as const) {
    it.effect(`retains a fenced original cursor after ${scenario}`, () => {
      const harness = makeRewindHarness();
      return Effect.gen(function* () {
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => rmSync(harness.homePath, { recursive: true, force: true })),
        );
        const adapter = yield* ClaudeAdapter;
        const originalCursor = { resume: harness.sessionId, turnCount: 3 };
        yield* adapter.startSession({
          threadId: THREAD_ID,
          runtimeMode: "approval-required",
          cwd: harness.cwd,
          resumeCursor: originalCursor,
        });
        if (scenario === "unverified exit")
          harness.query.exitFailure = new Error("Synthetic unconfirmed process exit");
        else
          harness.query.beforeExit = () =>
            writeFileSync(
              harness.sourcePath,
              `${harness.contents}{"type":"summary","summary":"late task"}\n`,
            );
        const result = yield* adapter.prepareRollbackThread!(THREAD_ID, 1, {
          firstRemovedTurnId: harness.third,
          retainedTurnCount: 2,
        }).pipe(Effect.flip);
        assert.equal(result._tag, "ProviderAdapterRewindOutcomeUnknownError");
        const restart = yield* adapter
          .startSession({
            threadId: THREAD_ID,
            runtimeMode: "approval-required",
            cwd: harness.cwd,
            resumeCursor: originalCursor,
          })
          .pipe(Effect.exit);
        assert.equal(restart._tag, "Failure");
        assert.equal(harness.createInputs.length, 1);
      }).pipe(Effect.provide(harness.layer));
    });
  }

  it.effect("refuses checkpoint preparation while a background descendant is live", () => {
    const harness = makeRewindHarness();
    return Effect.gen(function* () {
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => rmSync(harness.homePath, { recursive: true, force: true })),
      );
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        runtimeMode: "approval-required",
        cwd: harness.cwd,
        resumeCursor: { resume: harness.sessionId, turnCount: 3 },
      });
      const observed = yield* adapter.streamEvents.pipe(
        Stream.filter((event) => event.type === "task.started"),
        Stream.runHead,
        Effect.forkChild,
      );
      harness.query.emit({
        type: "system",
        subtype: "task_started",
        session_id: harness.sessionId,
        uuid: "71000000-0000-4000-8000-000000000007",
        task_id: "background-worker",
        tool_use_id: "agent-tool",
        task_type: "local_agent",
        description: "Background worker",
      } as SDKMessage);
      yield* Fiber.join(observed);
      const result = yield* adapter.prepareRollbackThread!(THREAD_ID, 1, {
        firstRemovedTurnId: harness.third,
        retainedTurnCount: 2,
      }).pipe(Effect.exit);
      assert.equal(result._tag, "Failure");
      assert.equal(harness.query.closeCalls, 0);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect(
    "prepares a cold/stopped rewind using boundary.coldSession and refuses mismatched or conflicting calls",
    () => {
      const harness = makeRewindHarness();
      return Effect.gen(function* () {
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => rmSync(harness.homePath, { recursive: true, force: true })),
        );
        const adapter = yield* ClaudeAdapter;
        const timestamp = "2026-10-04T00:00:00.000Z";
        const coldSession: ProviderSession = {
          provider: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          threadId: THREAD_ID,
          status: "closed",
          runtimeMode: "approval-required",
          cwd: harness.cwd,
          resumeCursor: { resume: harness.sessionId, turnCount: 3 },
          createdAt: timestamp,
          updatedAt: timestamp,
        };

        // Refuses mismatched turn counts without touching transcripts.
        const mismatch = yield* adapter.prepareRollbackThread!(THREAD_ID, 1, {
          firstRemovedTurnId: harness.third,
          retainedTurnCount: 1,
          coldSession,
        }).pipe(Effect.exit);
        assert.equal(mismatch._tag, "Failure");

        // Succeeds cleanly without starting any live query.
        const candidate = yield* adapter.prepareRollbackThread!(THREAD_ID, 1, {
          firstRemovedTurnId: harness.third,
          retainedTurnCount: 2,
          coldSession,
        });
        assert.equal(harness.createInputs.length, 0);
        assert.equal(candidate.status, "closed");
        const cursor = candidate.resumeCursor as { resume: string; turnCount: number } | undefined;
        assert.equal(cursor?.turnCount, 2);
        assert.notEqual(cursor?.resume, harness.sessionId);
        const candidateFile = path.join(harness.projectDirectory, `${cursor!.resume}.jsonl`);
        assert.isTrue(existsSync(candidateFile));
        assert.include(readFileSync(candidateFile, "utf8"), "kept in-turn steer");
        assert.notInclude(readFileSync(candidateFile, "utf8"), "third prompt must disappear");

        // Refuses boundary.coldSession when a live session is active for the same thread.
        yield* adapter.startSession({
          threadId: THREAD_ID,
          runtimeMode: "approval-required",
          cwd: harness.cwd,
          resumeCursor: { resume: harness.sessionId, turnCount: 3 },
        });
        const conflict = yield* adapter.prepareRollbackThread!(THREAD_ID, 1, {
          firstRemovedTurnId: harness.third,
          retainedTurnCount: 2,
          coldSession,
        }).pipe(Effect.exit);
        assert.equal(conflict._tag, "Failure");
      }).pipe(Effect.provide(harness.layer));
    },
  );
  it.effect(
    "binds child and session events to one query generation and replaces it only with a new query",
    () => {
      const harness = makeHarness({ newQueryPerSession: true, environment: {} });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const events: ProviderRuntimeEvent[] = [];
        const firstChildSeen = yield* Deferred.make<void>();
        const secondChildSeen = yield* Deferred.make<void>();
        yield* Stream.runForEach(adapter.streamEvents, (event) =>
          Effect.gen(function* () {
            events.push(event);
            if (event.type === "task.started") {
              if (event.payload.subagent?.label === "Original worker")
                yield* Deferred.succeed(firstChildSeen, undefined);
              if (event.payload.subagent?.label === "Replacement worker")
                yield* Deferred.succeed(secondChildSeen, undefined);
            }
          }),
        ).pipe(Effect.forkChild);
        const original = yield* adapter.startSession({
          threadId: THREAD_ID,
          runtimeMode: "full-access",
        });
        assert.match(
          original.subagentRuntimeId!,
          /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/u,
        );
        yield* adapter.sendTurn({
          threadId: THREAD_ID,
          input: "Synthetic prompt",
          attachments: [],
        });
        harness.query.emit({
          type: "system",
          subtype: "task_started",
          task_id: "same-child",
          tool_use_id: "original-tool",
          description: "Original worker",
          task_type: "local_agent",
          session_id: "same-native-history",
          uuid: "original-child-start",
        } as unknown as SDKMessage);
        yield* Deferred.await(firstChildSeen);
        assert.equal(
          (yield* adapter.listSessions())[0]?.subagentRuntimeId,
          original.subagentRuntimeId,
        );
        yield* adapter.stopSession(THREAD_ID);
        const replacement = yield* adapter.startSession({
          threadId: THREAD_ID,
          runtimeMode: "full-access",
        });
        assert.notEqual(replacement.subagentRuntimeId, original.subagentRuntimeId);
        harness.queries[1]!.emit({
          type: "system",
          subtype: "task_started",
          task_id: "same-child",
          tool_use_id: "replacement-tool",
          description: "Replacement worker",
          task_type: "local_agent",
          session_id: "same-native-history",
          uuid: "replacement-child-start",
        } as unknown as SDKMessage);
        yield* Deferred.await(secondChildSeen);
        const childEvents = events.filter((event) => event.type === "task.started");
        assert.deepEqual(
          childEvents.map((event) => event.subagentRuntimeId),
          [original.subagentRuntimeId, replacement.subagentRuntimeId],
        );
        for (const event of childEvents)
          assert.equal(event.payload.subagent?.runtimeId, event.subagentRuntimeId);
        const exit = events.find((event) => event.type === "session.exited");
        assert.equal(exit?.subagentRuntimeId, original.subagentRuntimeId);
        assert.deepEqual(
          events
            .filter((event) => event.type === "session.started")
            .map((event) => event.subagentRuntimeId),
          [original.subagentRuntimeId, replacement.subagentRuntimeId],
        );
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "uses the selected login environment while retaining per-query concurrency snapshots",
    () => {
      const selectedConfigDirectory = path.resolve(os.homedir(), ".claude");
      const selectedEnvironment = Object.freeze({
        CLAUDE_CONFIG_DIR: selectedConfigDirectory,
        CAFE_TEST_LOGIN_SELECTION: "existing-cafe-login",
      });
      let resolutions = 0;
      const harness = makeHarness({
        newQueryPerSession: true,
        environment: { CAFE_TEST_LOGIN_SELECTION: "unresolved-base" },
        claudeConfig: { maxOutputTokens: 128_000 },
        resolveEnvironment: Effect.sync(() => {
          resolutions++;
          return selectedEnvironment;
        }),
      });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        assert.equal(resolutions, 0);
        yield* adapter.startSession({
          threadId: THREAD_ID,
          runtimeMode: "full-access",
          maxConcurrentSubagents: 1,
        });
        const first = harness.createInputs[0]?.options.env;
        yield* adapter.startSession({
          threadId: ThreadId.make("claude-selected-login-sibling"),
          runtimeMode: "full-access",
          maxConcurrentSubagents: 64,
        });
        assert.equal(resolutions, 2);
        for (const input of harness.createInputs) {
          assert.equal(input.options.env?.CLAUDE_CONFIG_DIR, selectedConfigDirectory);
          assert.equal(input.options.env?.CAFE_TEST_LOGIN_SELECTION, "existing-cafe-login");
          assert.equal(input.options.env?.CLAUDE_CODE_MAX_OUTPUT_TOKENS, "128000");
        }
        assert.equal(first?.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS, "1");
        assert.equal(
          harness.createInputs[1]?.options.env?.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS,
          "64",
        );
        assert.notEqual(first, harness.createInputs[1]?.options.env);
        assert.deepEqual(selectedEnvironment, {
          CLAUDE_CONFIG_DIR: selectedConfigDirectory,
          CAFE_TEST_LOGIN_SELECTION: "existing-cafe-login",
        });
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect(
    "isolates Claude output budgets by account and preserves inherited policy on omission",
    () => {
      const baseEnvironment = Object.freeze({ CLAUDE_CODE_MAX_OUTPUT_TOKENS: "32000" });
      const first = makeHarness({
        instanceId: ProviderInstanceId.make("claude_output_first"),
        environment: baseEnvironment,
        claudeConfig: { maxOutputTokens: 128_000 },
        cwd: os.tmpdir(),
        baseDir: os.tmpdir(),
      });
      const second = makeHarness({
        instanceId: ProviderInstanceId.make("claude_output_second"),
        environment: baseEnvironment,
        claudeConfig: { maxOutputTokens: 64_000 },
        cwd: os.tmpdir(),
        baseDir: os.tmpdir(),
      });
      const omitted = makeHarness({
        instanceId: ProviderInstanceId.make("claude_output_inherited"),
        environment: baseEnvironment,
        cwd: os.tmpdir(),
        baseDir: os.tmpdir(),
      });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "full-access" });
        const firstEnv = first.createInputs[0]?.options.env;
        for (const [harness, expected] of [
          [second, "64000"],
          [omitted, "32000"],
        ] as const) {
          yield* Effect.gen(function* () {
            const siblingAdapter = yield* ClaudeAdapter;
            yield* siblingAdapter.startSession({ threadId: THREAD_ID, runtimeMode: "full-access" });
            assert.equal(
              harness.createInputs[0]?.options.env?.CLAUDE_CODE_MAX_OUTPUT_TOKENS,
              expected,
            );
            assert.notEqual(harness.createInputs[0]?.options.env, firstEnv);
          }).pipe(Effect.provide(harness.layer));
          assert.equal(first.query.closeCalls, 0);
          assert.equal(firstEnv?.CLAUDE_CODE_MAX_OUTPUT_TOKENS, "128000");
        }
        assert.equal(baseEnvironment.CLAUDE_CODE_MAX_OUTPUT_TOKENS, "32000");
        assert.notProperty(first.createInputs[0]?.options ?? {}, "maxOutputTokens");
      }).pipe(Effect.provide(first.layer));
    },
  );

  it.effect(
    "isolates per-chat Claude concurrency environments and snapshots inherited/reset overrides",
    () => {
      const baseEnvironment = Object.freeze({ CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: "128" });
      const harness = makeHarness({
        newQueryPerSession: true,
        environment: baseEnvironment,
        claudeConfig: { maxConcurrentSubagents: 20 },
      });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const first = yield* adapter.startSession({
          threadId: THREAD_ID,
          runtimeMode: "full-access",
          maxConcurrentSubagents: 1,
        });
        const firstEnvironment = harness.createInputs[0]?.options.env;
        const second = yield* adapter.startSession({
          threadId: ThreadId.make("claude-limit-sibling"),
          runtimeMode: "full-access",
          maxConcurrentSubagents: 64,
        });
        const inherited = yield* adapter.startSession({
          threadId: ThreadId.make("claude-limit-inherited"),
          runtimeMode: "full-access",
          maxConcurrentSubagents: null,
        });
        const legacy = yield* adapter.startSession({
          threadId: ThreadId.make("claude-limit-legacy-config"),
          runtimeMode: "full-access",
        });
        assert.equal(first.maxConcurrentSubagents, 1);
        assert.equal(second.maxConcurrentSubagents, 64);
        assert.equal(inherited.maxConcurrentSubagents, null);
        assert.equal(legacy.maxConcurrentSubagents, 20);
        assert.deepEqual(
          harness.createInputs.map(
            (input) => input.options.env?.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS,
          ),
          ["1", "64", "128", "20"],
        );
        assert.equal(firstEnvironment?.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS, "1");
        assert.notEqual(firstEnvironment, harness.createInputs[1]?.options.env);
        assert.equal(baseEnvironment.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS, "128");
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect(
    "guarded idle Claude restart preserves resume selection and delegates native defaults on reset",
    () => {
      const harness = makeHarness({
        subagentConcurrencySupported: true,
        newQueryPerSession: true,
        environment: { CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: "32" },
      });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: THREAD_ID,
          runtimeMode: "full-access",
          maxConcurrentSubagents: 8,
        });
        const reset = yield* adapter.startSession({
          threadId: THREAD_ID,
          runtimeMode: "full-access",
          maxConcurrentSubagents: null,
          requireIdleForSubagentLimitChange: true,
        });
        assert.equal(reset.maxConcurrentSubagents, null);
        assert.equal(harness.query.closeCalls, 1);
        assert.equal(
          harness.createInputs[1]?.options.env?.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS,
          "32",
        );
        assert.equal(
          harness.createInputs[0]?.options.env?.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS,
          "8",
        );
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect(
    "rejects guarded active Claude replacement and malformed limits before process teardown",
    () => {
      const harness = makeHarness({ subagentConcurrencySupported: true, environment: {} });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: THREAD_ID,
          runtimeMode: "full-access",
          maxConcurrentSubagents: 8,
        });
        yield* adapter.sendTurn({
          threadId: THREAD_ID,
          input: "synthetic test input",
          attachments: [],
        });
        const denied = yield* adapter
          .startSession({
            threadId: THREAD_ID,
            runtimeMode: "full-access",
            maxConcurrentSubagents: 4,
            requireIdleForSubagentLimitChange: true,
          })
          .pipe(Effect.result);
        assert.equal(denied._tag, "Failure");
        if (denied._tag === "Failure")
          assert.equal(
            "remoteErrorTag" in denied.failure ? denied.failure.remoteErrorTag : null,
            "subagent-concurrency-active",
          );
        for (const maxConcurrentSubagents of [0, 65, 1.5, NaN, Infinity]) {
          const result = yield* adapter
            .startSession({
              threadId: THREAD_ID,
              runtimeMode: "full-access",
              maxConcurrentSubagents,
            })
            .pipe(Effect.result);
          assert.equal(result._tag, "Failure");
        }
        assert.equal(harness.query.closeCalls, 0);
        assert.equal(harness.query.interruptCalls.length, 0);
        assert.equal(harness.createInputs.length, 1);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("retains an active restricted Claude query during an access upgrade", () => {
    const harness = makeHarness({ environment: {} });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "approval-required" });
      yield* adapter.sendTurn({
        threadId: THREAD_ID,
        input: "synthetic test input",
        attachments: [],
      });
      const denied = yield* adapter
        .startSession({ threadId: THREAD_ID, runtimeMode: "full-access" })
        .pipe(Effect.result);
      assert.equal(denied._tag, "Failure");
      if (denied._tag === "Failure")
        assert.equal(
          "remoteErrorTag" in denied.failure ? denied.failure.remoteErrorTag : null,
          "chat-access-upgrade-active",
        );
      assert.equal(harness.query.closeCalls, 0);
      assert.equal(harness.query.interruptCalls.length, 0);
      assert.equal(harness.createInputs.length, 1);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "refuses concurrency replacement with an uncertain hidden child after an idle root",
    () => {
      const harness = makeHarness({ subagentConcurrencySupported: true, environment: {} });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: THREAD_ID,
          runtimeMode: "full-access",
          maxConcurrentSubagents: 8,
        });
        const childObserved = yield* Stream.runHead(
          adapter.streamEvents.pipe(Stream.filter((event) => event.type === "task.started")),
        ).pipe(Effect.forkChild);
        harness.query.emit({
          type: "system",
          subtype: "task_started",
          task_id: "hidden-child",
          tool_use_id: "hidden-tool",
          task_type: "local_agent",
          spawn_depth: 1,
          skip_transcript: true,
          description: "Private background child",
          session_id: "synthetic-session",
          uuid: "synthetic-hidden-start",
        } as unknown as SDKMessage);
        yield* Fiber.join(childObserved);
        const denied = yield* adapter
          .startSession({
            threadId: THREAD_ID,
            runtimeMode: "full-access",
            maxConcurrentSubagents: 4,
            requireIdleForSubagentLimitChange: true,
          })
          .pipe(Effect.result);
        assert.equal(denied._tag, "Failure");
        assert.equal(harness.query.closeCalls, 0);
        assert.equal(harness.query.interruptCalls.length, 0);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("keeps the exact Claude query until its post-turn native shell task completes", () => {
    const harness = makeHarness({ nativeVersion: "2.1.295" });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      assert.ok(adapter.reapIdleSession);
      const rootFinished = yield* Deferred.make<void>();
      const taskFinished = yield* Deferred.make<void>();
      const taskId = RuntimeTaskId.make("idle-reaper-background-bash");
      yield* adapter.streamEvents.pipe(
        Stream.runForEach((event) => {
          if (event.type === "turn.completed") return Deferred.succeed(rootFinished, undefined);
          if (event.type === "task.completed" && event.payload.taskId === taskId) {
            return Deferred.succeed(taskFinished, undefined);
          }
          return Effect.void;
        }),
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        runtimeMode: "full-access",
      });
      assert.ok(session.subagentRuntimeId);
      const runtimeId = SubagentRuntimeId.make(session.subagentRuntimeId);
      yield* adapter.sendTurn({
        threadId: THREAD_ID,
        input: "Start a synthetic background shell task.",
      });
      emitWorkflowFixtureInit(harness.query, "2.1.295");
      const task = {
        task_id: taskId,
        tool_use_id: "idle-reaper-bash-tool",
        run_id: "idle-reaper-bash-run",
        task_type: "local_bash",
        description: "Synthetic background shell task",
      };
      emitWorkflowFixtureSystemMessage(harness.query, "task_started", task);
      harness.query.emit(makeSuccessfulClaudeResult(WORKFLOW_FIXTURE_SESSION_ID));
      yield* Deferred.await(rootFinished);
      yield* Effect.yieldNow;
      assert.equal((yield* adapter.listSessions())[0]?.status, "ready");
      assert.equal(yield* adapter.reapIdleSession(THREAD_ID, runtimeId), false);
      assert.equal(harness.query.closeCalls, 0);

      emitWorkflowFixtureSystemMessage(harness.query, "task_notification", {
        ...task,
        status: "completed",
        summary: "Synthetic shell task finished.",
        output_file: "",
      });
      yield* Deferred.await(taskFinished);
      yield* Effect.yieldNow;
      const otherRuntimeId = SubagentRuntimeId.make("82ab59a2-37e0-4eb1-a0d5-6b5c3e3edd07");
      assert.equal(yield* adapter.reapIdleSession(THREAD_ID, otherRuntimeId), false);
      assert.equal(harness.query.closeCalls, 0);
      assert.equal(yield* adapter.reapIdleSession(THREAD_ID, runtimeId), true);
      assert.equal(harness.query.closeCalls, 1);
      assert.equal(harness.query.waitForExitCalls, 1);
      assert.deepEqual(yield* adapter.listSessions(), []);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("starts again after an idle sweep could not close the retained Claude query", () => {
    const harness = makeHarness({ newQueryPerSession: true, environment: {} });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      assert.ok(adapter.reapIdleSession);
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        runtimeMode: "full-access",
      });
      assert.ok(session.subagentRuntimeId);
      harness.query.closeFailure = new Error("synthetic idle close failure");
      const swept = yield* adapter
        .reapIdleSession(THREAD_ID, SubagentRuntimeId.make(session.subagentRuntimeId))
        .pipe(Effect.result);
      assert.equal(swept._tag, "Failure");
      assert.equal(yield* adapter.hasSession(THREAD_ID), false);

      harness.query.closeFailure = undefined;
      const next = yield* adapter.startSession({
        threadId: THREAD_ID,
        runtimeMode: "full-access",
      });
      assert.equal(next.status, "ready");
      // The sweep required the native exit, so the retry must observe it too.
      assert.equal(harness.query.closeCalls, 2);
      assert.equal(harness.query.waitForExitCalls, 1);
      assert.equal(harness.createInputs.length, 2);
      assert.lengthOf(yield* adapter.listSessions(), 1);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "refuses retirement while a consumed SDK child message is blocked before native status binding",
    () =>
      Effect.gen(function* () {
        const loggerEntered = yield* Deferred.make<void>();
        const releaseLogger = yield* Deferred.make<void>();
        const harness = makeHarness({
          subagentConcurrencySupported: true,
          environment: {},
          nativeEventLogger: {
            filePath: "memory://in-flight-child-fixture",
            write: () =>
              Deferred.succeed(loggerEntered, undefined).pipe(
                Effect.andThen(Deferred.await(releaseLogger)),
              ),
            close: () => Effect.void,
          },
        });
        yield* Effect.gen(function* () {
          const adapter = yield* ClaudeAdapter;
          yield* adapter.startSession({
            threadId: THREAD_ID,
            runtimeMode: "full-access",
            maxConcurrentSubagents: 8,
          });
          harness.query.emit({
            type: "system",
            subtype: "task_started",
            task_id: "consumed-child",
            tool_use_id: "consumed-tool",
            task_type: "local_agent",
            spawn_depth: 1,
            skip_transcript: true,
            description: "Synthetic child",
            session_id: "synthetic-session",
            uuid: "synthetic-consumed-start",
          } as unknown as SDKMessage);
          yield* Deferred.await(loggerEntered);
          const denied = yield* adapter
            .startSession({
              threadId: THREAD_ID,
              runtimeMode: "full-access",
              maxConcurrentSubagents: 4,
              requireIdleForSubagentLimitChange: true,
            })
            .pipe(Effect.result);
          assert.equal(denied._tag, "Failure");
          if (denied._tag === "Failure")
            assert.equal(
              "remoteErrorTag" in denied.failure ? denied.failure.remoteErrorTag : null,
              "subagent-concurrency-active",
            );
          assert.equal(harness.query.closeCalls, 0);
          assert.equal(harness.query.interruptCalls.length, 0);
          assert.equal(harness.createInputs.length, 1);
        }).pipe(
          Effect.ensuring(Deferred.succeed(releaseLogger, undefined)),
          Effect.provideService(Random.Random, makeDeterministicRandomService()),
          Effect.provide(harness.layer),
        );
      }),
  );

  it.effect(
    "does not launch a competing Claude query after guarded native closure is inconclusive",
    () => {
      const harness = makeHarness({
        subagentConcurrencySupported: true,
        newQueryPerSession: true,
        environment: {},
      });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: THREAD_ID,
          runtimeMode: "full-access",
          maxConcurrentSubagents: 8,
        });
        harness.query.closeFailure = new Error("private synthetic SDK close detail");
        const denied = yield* adapter
          .startSession({
            threadId: THREAD_ID,
            runtimeMode: "full-access",
            maxConcurrentSubagents: 4,
            requireIdleForSubagentLimitChange: true,
          })
          .pipe(Effect.result);
        assert.equal(denied._tag, "Failure");
        if (denied._tag === "Failure") {
          assert.equal(
            "remoteErrorTag" in denied.failure ? denied.failure.remoteErrorTag : null,
            "subagent-concurrency-retirement-uncertain",
          );
          assert.equal(
            encodeProviderJsonString(denied.failure).includes("private synthetic"),
            false,
          );
        }
        const retry = yield* adapter
          .startSession({
            threadId: THREAD_ID,
            runtimeMode: "full-access",
            maxConcurrentSubagents: 4,
          })
          .pipe(Effect.result);
        assert.equal(retry._tag, "Failure");
        assert.equal(harness.createInputs.length, 1);
        // The later start retried closing the same query before refusing.
        assert.equal(harness.query.closeCalls, 2);
        // Explicit stop can retry the same query and discharge its ownership
        // fence only when native closure is finally conclusive.
        harness.query.closeFailure = undefined;
        yield* adapter.stopSession(THREAD_ID);
        yield* adapter.startSession({
          threadId: THREAD_ID,
          runtimeMode: "full-access",
          maxConcurrentSubagents: 4,
        });
        assert.equal(harness.query.closeCalls, 3);
        assert.equal(harness.createInputs.length, 2);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect(
    "fences an ordinary Claude replacement when native close fails during best-effort cleanup",
    () => {
      const harness = makeHarness({ newQueryPerSession: true, environment: {} });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "full-access" });
        harness.query.closeFailure = new Error("private ordinary-close fixture detail");
        const denied = yield* adapter
          .startSession({ threadId: THREAD_ID, runtimeMode: "full-access" })
          .pipe(Effect.result);
        assert.equal(denied._tag, "Failure");
        if (denied._tag === "Failure") {
          assert.equal(
            "remoteErrorTag" in denied.failure ? denied.failure.remoteErrorTag : null,
            "subagent-concurrency-retirement-uncertain",
          );
        }
        assert.equal(harness.createInputs.length, 1);
        assert.equal(harness.query.closeCalls, 1);
        harness.query.closeFailure = undefined;
        // A failed chat offers no Stop control. The next message's start closes
        // the retained query itself and only then opens the replacement.
        const recovered = yield* adapter.startSession({
          threadId: THREAD_ID,
          runtimeMode: "full-access",
        });
        assert.equal(recovered.status, "ready");
        assert.equal(harness.query.closeCalls, 2);
        assert.equal(harness.createInputs.length, 2);
        assert.lengthOf(yield* adapter.listSessions(), 1);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("returns validation error for non-claude provider on startSession", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const result = yield* adapter
        .startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("codex"),
          runtimeMode: "full-access",
        })
        .pipe(Effect.result);

      assert.equal(result._tag, "Failure");
      if (result._tag !== "Failure") {
        return;
      }
      assert.deepEqual(
        result.failure,
        new ProviderAdapterValidationError({
          provider: ProviderDriverKind.make("claudeAgent"),
          operation: "startSession",
          issue: "Expected provider 'claudeAgent' but received 'codex'.",
        }),
      );
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("derives bypass permission mode from full-access runtime policy", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.deepEqual(createInput?.options.settingSources, ["user", "project", "local"]);
      assert.equal(createInput?.options.permissionMode, "bypassPermissions");
      assert.equal(createInput?.options.allowDangerouslySkipPermissions, true);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("binds Manual approvals while loading Claude filesystem settings sources", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "approval-required",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.deepEqual(createInput?.options.settingSources, ["user", "project", "local"]);
      // SDK 0.3.286 delegates an omitted permission mode to native settings,
      // including Auto defaults. Loading those sources must not override the
      // user's explicit Manual policy, on creation or the first prompt.
      assert.equal(createInput?.options.permissionMode, "default");
      assert.equal(createInput?.options.allowDangerouslySkipPermissions, undefined);
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "inspect with manual approvals",
        interactionMode: "default",
        attachments: [],
      });
      assert.deepEqual(harness.query.setPermissionModeCalls, []);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("starts classifier-backed Claude auto mode without enabling bypass", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "approval-required",
        interactionMode: "auto",
      });
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "work autonomously",
        interactionMode: "auto",
        attachments: [],
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(createInput?.options.permissionMode, "auto");
      assert.equal(createInput?.options.allowDangerouslySkipPermissions, undefined);
      assert.deepEqual(harness.query.setPermissionModeCalls, []);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("forwards effort, cwd and additional directories into claude query options", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-opus-4-6",
          [{ id: "effort", value: "max" }],
        ),
        cwd: "/tmp/project",
        additionalDirectories: ["/tmp/docs", "/tmp/tools"],
        runtimeMode: "full-access",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(createInput?.options.effort, "max");
      assert.deepEqual(createInput?.options.additionalDirectories, [
        "/tmp/project",
        "/tmp/docs",
        "/tmp/tools",
      ]);
      assert.deepEqual(session.additionalDirectories, ["/tmp/docs", "/tmp/tools"]);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("runs Claude SDK sessions with the configured Claude HOME", () => {
    const harness = makeHarness({ claudeConfig: { homePath: "~/.claude-work" } });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-opus-4-6",
        ),
        runtimeMode: "full-access",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(createInput?.options.env?.HOME, path.join(os.homedir(), ".claude-work"));
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it("encodes Claude project directory names with punctuation replacement and bounded long-path hashing", () => {
    assert.equal(
      encodeClaudeProjectDirectoryName(String.raw`C:\Users\mike\work.dir`),
      "C--Users-mike-work-dir",
    );
    assert.equal(encodeClaudeProjectDirectoryName("a".repeat(201)), `${"a".repeat(200)}-rkvsv5`);
  });

  it("resolves Claude model options without starting an SDK session", () => {
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const cases = [
      {
        name: "Sonnet 5.5 honors max effort while ignoring stale Fast and 200K choices",
        selection: createModelSelection(instanceId, "claude-sonnet-5-5", [
          { id: "effort", value: "max" },
          { id: "fastMode", value: true },
          { id: "contextWindow", value: "200k" },
        ]),
        expected: {
          model: "claude-sonnet-5-5",
          effort: "max",
          context: undefined,
          settings: {},
        },
      },
      {
        name: "Opus 5.5 preserves fixed 1M context, max effort and Fast off",
        selection: createModelSelection(instanceId, "claude-opus-5-5", [
          { id: "effort", value: "max" },
          { id: "fastMode", value: false },
        ]),
        expected: {
          model: "claude-opus-5-5[1m]",
          effort: "max",
          context: 1000000,
          settings: { fastMode: false },
        },
      },
      {
        name: "Opus 5 supports max effort and fast mode with fixed 1M context",
        selection: createModelSelection(instanceId, "claude-opus-5", [
          { id: "effort", value: "max" },
          { id: "fastMode", value: true },
        ]),
        expected: {
          model: "claude-opus-5[1m]",
          effort: "max",
          context: 1000000,
          settings: { fastMode: true },
        },
      },
      {
        name: "Opus 4.7 default effort",
        selection: createModelSelection(instanceId, "claude-opus-4-7"),
        expected: { model: "claude-opus-4-7", effort: "xhigh", context: 200000, settings: {} },
      },
      {
        name: "Fable ultrathink uses max with 1M context",
        selection: createModelSelection(instanceId, "claude-fable-5", [
          { id: "effort", value: "ultrathink" },
          { id: "contextWindow", value: "1m" },
        ]),
        expected: { model: "claude-fable-5[1m]", effort: "max", context: 1000000, settings: {} },
      },
      {
        name: "Haiku ignores adaptive effort and supports thinking toggle",
        selection: createModelSelection(instanceId, "claude-haiku-4-5", [
          { id: "effort", value: "high" },
          { id: "thinking", value: false },
        ]),
        expected: {
          model: "claude-haiku-4-5",
          effort: null,
          context: undefined,
          settings: { alwaysThinkingEnabled: false },
        },
      },
      {
        name: "Sonnet caps ultrathink and ignores fast mode and thinking toggle",
        selection: createModelSelection(instanceId, "claude-sonnet-4-6", [
          { id: "effort", value: "ultrathink" },
          { id: "thinking", value: false },
          { id: "fastMode", value: true },
        ]),
        expected: { model: "claude-sonnet-4-6", effort: "high", context: 200000, settings: {} },
      },
      {
        name: "Opus 4.6 ignores removed fast mode",
        selection: createModelSelection(instanceId, "claude-opus-4-6", [
          { id: "fastMode", value: true },
        ]),
        expected: {
          model: "claude-opus-4-6",
          effort: "high",
          context: 200000,
          settings: {},
        },
      },
    ];

    for (const testCase of cases) {
      const resolved = resolveClaudeModelSessionOptions(testCase.selection);
      assert.equal(resolved.apiModelId, testCase.expected.model, testCase.name);
      assert.equal(resolved.effectiveEffort, testCase.expected.effort, testCase.name);
      assert.equal(resolved.selectedContextWindowTokens, testCase.expected.context, testCase.name);
      assert.deepEqual(
        resolved.settings as unknown,
        testCase.expected.settings as unknown,
        testCase.name,
      );
      assert.equal(resolved.agentProgressSummaries, false, testCase.name);
    }

    const concise = resolveClaudeModelSessionOptions(
      createModelSelection(instanceId, "claude-opus-5", [{ id: "outputStyle", value: "concise" }]),
    );
    assert.deepEqual(concise.settings as unknown, { outputStyle: "Concise" });

    const noProgressSummaries = resolveClaudeModelSessionOptions(
      createModelSelection(instanceId, "claude-opus-5", [
        { id: "agentProgressSummaries", value: false },
      ]),
    );
    assert.equal(noProgressSummaries.agentProgressSummaries, false);

    const unsupportedOutputStyle = resolveClaudeModelSessionOptions(
      createModelSelection(instanceId, "claude-opus-5", [
        { id: "outputStyle", value: "untrusted-custom-style" },
      ]),
    );
    assert.deepEqual(unsupportedOutputStyle.settings as unknown, {});
  });

  it("keeps native Max and qualified Ultracode independent and rejects stale eligibility", () => {
    const instanceId = ProviderInstanceId.make("claudeAgent");
    for (const ultracode of [true, false]) {
      const selection = createModelSelection(instanceId, "claude-opus-5-5", [
        { id: "effort", value: "max" },
        { id: "ultracode", value: ultracode },
      ]);
      const qualified = resolveClaudeModelSessionOptions(selection, undefined, "2.1.288");
      assert.equal(qualified.effectiveEffort, "max");
      assert.deepEqual(qualified.settings, { ultracode });
      for (const version of [undefined, null, "unknown", "2.1.283"]) {
        const stale = resolveClaudeModelSessionOptions(selection, undefined, version);
        assert.equal(stale.effectiveEffort, "max");
        assert.deepEqual(stale.settings, {});
      }
    }
    const unsupported = resolveClaudeModelSessionOptions(
      createModelSelection(instanceId, "claude-haiku-4-5", [{ id: "ultracode", value: true }]),
      undefined,
      "2.1.288",
    );
    assert.deepEqual(unsupported.settings, {});
    const forgedEffort = resolveClaudeModelSessionOptions(
      createModelSelection(instanceId, "claude-opus-5-5", [{ id: "effort", value: "ultracode" }]),
      undefined,
      "2.1.288",
    );
    assert.equal(forgedEffort.effectiveEffort, "medium");
    assert.deepEqual(forgedEffort.settings, {});
  });

  it.effect(
    "starts native Max plus Ultracode through public options without changing approvals",
    () => {
      const harness = makeHarness({ nativeVersion: "2.1.288", environment: {} });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const selection = createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-opus-5-5",
          [
            { id: "effort", value: "max" },
            { id: "ultracode", value: true },
          ],
        );
        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "approval-required",
          modelSelection: selection,
        });
        const options = harness.getLastCreateQueryInput()?.options;
        assert.equal(options?.effort, "max");
        assert.deepEqual(options?.settings, { ultracode: true });
        assert.equal(options?.settingsDelivery, "argv");
        assert.equal(options?.permissionMode, "default");
        assert.equal(options?.allowDangerouslySkipPermissions, undefined);
        assert.equal(typeof options?.canUseTool, "function");
        assert.deepEqual(session.modelSelection, selection);
        yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "hello",
          modelSelection: selection,
        });
        assert.deepEqual(harness.query.applyFlagSettingsCalls, []);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("updates concrete effort and preserves or explicitly disables native Ultracode", () => {
    const harness = makeHarness({ nativeVersion: "2.1.288", environment: {} });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const instanceId = ProviderInstanceId.make("claudeAgent");
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "approval-required",
        modelSelection: createModelSelection(instanceId, "claude-opus-5-5", [
          { id: "effort", value: "high" },
          { id: "ultracode", value: true },
        ]),
      });
      const first = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        modelSelection: createModelSelection(instanceId, "claude-opus-5-5", [
          { id: "effort", value: "max" },
          { id: "ultracode", value: true },
        ]),
      });
      assert.deepEqual(harness.query.applyFlagSettingsCalls, [
        { effortLevel: "max", ultracode: true },
      ]);
      harness.query.emit({
        ...makeSuccessfulClaudeResult("ultracode-session"),
        user_message_uuid: first.turnId,
      });
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      const second = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "again",
        modelSelection: createModelSelection(instanceId, "claude-opus-5-5", [
          { id: "effort", value: "max" },
          { id: "ultracode", value: false },
        ]),
      });
      assert.deepEqual(harness.query.applyFlagSettingsCalls, [
        { effortLevel: "max", ultracode: true },
        { ultracode: false },
      ]);
      harness.query.emit({
        ...makeSuccessfulClaudeResult("ultracode-session"),
        user_message_uuid: second.turnId,
      });
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "default",
        modelSelection: createModelSelection(instanceId, "claude-opus-5-5", [
          { id: "effort", value: "max" },
        ]),
      });
      assert.deepEqual(harness.query.applyFlagSettingsCalls, [
        { effortLevel: "max", ultracode: true },
        { ultracode: false },
        { ultracode: null },
      ]);
      assert.deepEqual(harness.query.setPermissionModeCalls, []);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("does not enqueue a turn if public native flag admission fails", () => {
    const harness = makeHarness({ nativeVersion: "2.1.288", environment: {} });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const instanceId = ProviderInstanceId.make("claudeAgent");
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "approval-required",
        modelSelection: createModelSelection(instanceId, "claude-opus-5-5"),
      });
      harness.query.flagSettingsFailure = new Error("Synthetic flag admission rejected");
      const rejected = yield* adapter
        .sendTurn({
          threadId: session.threadId,
          input: "never admitted",
          modelSelection: createModelSelection(instanceId, "claude-opus-5-5", [
            { id: "ultracode", value: true },
          ]),
        })
        .pipe(Effect.exit);
      assert.equal(rejected._tag, "Failure");
      assert.equal((yield* adapter.readThread(session.threadId)).turns.length, 0);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("configures Claude SDK streaming without unused prompt suggestions", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(createInput?.options.includePartialMessages, true);
      assert.equal(createInput?.options.forwardSubagentText, true);
      assert.equal(createInput?.options.agentProgressSummaries, false);
      assert.equal(createInput?.options.promptSuggestions, false);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("seeds fresh Claude native titles with sanitized single-line labels", () => {
    const harness = makeHarness({ newQueryPerSession: true });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      for (const [index, [, title, expectedTitle]] of [
        ["existing Cafe label", "Cafe's task label", "Cafe's task label"],
        ["missing label fallback", undefined, "Cafe Code task"],
        ["control-only label fallback", "\u0000\n\u202e", "Cafe Code task"],
        ["safe single-line label", "Task\n\u202e title", "Task title"],
        [
          "bounded label",
          "x".repeat(PROVIDER_SESSION_TITLE_MAX_CHARS + 20),
          "x".repeat(PROVIDER_SESSION_TITLE_MAX_CHARS),
        ],
      ].entries()) {
        yield* adapter.startSession({
          threadId: THREAD_ID,
          ...(title !== undefined ? { title } : {}),
          runtimeMode: "full-access",
        });
        assert.equal(harness.getLastCreateQueryInput()?.options.title, expectedTitle);
        if (index === 0) {
          yield* adapter.sendTurn({ threadId: THREAD_ID, input: "Do the requested work." });
          const message = yield* Effect.promise(() =>
            readFirstPromptMessage(harness.getLastCreateQueryInput()),
          );
          assert.deepEqual(message?.message.content, [
            { type: "text", text: "Do the requested work." },
          ]);
        }
        yield* adapter.stopSession(THREAD_ID);
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "opts in to Claude subagent progress summary model calls when explicitly enabled",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          modelSelection: createModelSelection(
            ProviderInstanceId.make("claudeAgent"),
            "claude-opus-5",
            [{ id: "agentProgressSummaries", value: true }],
          ),
          runtimeMode: "full-access",
        });

        const createInput = harness.getLastCreateQueryInput();
        assert.equal(createInput?.options.agentProgressSummaries, true);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("sends and reports an explicit normal-speed Claude session", () => {
    const harness = makeHarness({ nativeVersion: "2.1.327" });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const eventsFiber = yield* Stream.take(adapter.streamEvents, 3).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-opus-5",
          [{ id: "fastMode", value: false }],
        ),
        runtimeMode: "full-access",
      });
      assert.deepEqual(harness.getLastCreateQueryInput()?.options.settings, { fastMode: false });
      assert.equal(harness.getLastCreateQueryInput()?.options.settingsDelivery, "initialize");
      const events = Array.from(yield* Fiber.join(eventsFiber));
      const configured = events.find((event) => event.type === "session.configured");
      assert.equal(configured?.type, "session.configured");
      if (configured?.type === "session.configured") {
        assert.equal(configured.payload.config.fastMode, false);
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("marks streamed Cafe prompts as human-originated Claude input", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "Check provider provenance",
        attachments: [],
      });

      const message = yield* Effect.promise(() =>
        readFirstPromptMessage(harness.getLastCreateQueryInput()),
      );
      assert.deepEqual(message?.origin, { kind: "human" });
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("runs ultrathink at the model's highest effort with the prompt keyword", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-fable-5",
          [{ id: "effort", value: "ultrathink" }],
        ),
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "Investigate the edge cases",
        attachments: [],
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-fable-5",
          [{ id: "effort", value: "ultrathink" }],
        ),
      });

      const createInput = harness.getLastCreateQueryInput();
      // Ultrathink is the top tier: highest concrete CLI effort (max on
      // Fable 5) plus the upstream deeper-reasoning prompt keyword.
      assert.equal(createInput?.options.effort, "max");
      const promptText = yield* Effect.promise(() => readFirstPromptText(createInput));
      assert.equal(promptText, "Ultrathink:\nInvestigate the edge cases");
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect.each(["What's in this image?", ""])(
    "embeds image attachments in Claude user messages with text %j",
    (text) => {
      const baseDir = mkdtempSync(path.join(os.tmpdir(), "claude-attachments-"));
      const harness = makeHarness({
        cwd: "/tmp/project-claude-attachments",
        baseDir,
      });
      return Effect.gen(function* () {
        yield* Effect.addFinalizer(() =>
          Effect.sync(() =>
            rmSync(baseDir, {
              recursive: true,
              force: true,
            }),
          ),
        );

        const adapter = yield* ClaudeAdapter;
        const { attachmentsDir } = yield* ServerConfig;

        const attachment = {
          type: "image" as const,
          id: "thread-claude-attachment-12345678-1234-1234-1234-123456789abc",
          name: "diagram.png",
          mimeType: "image/png",
          sizeBytes: 4,
        };
        const attachmentPath = path.join(attachmentsDir, attachmentRelativePath(attachment));
        mkdirSync(path.dirname(attachmentPath), { recursive: true });
        writeFileSync(attachmentPath, Uint8Array.from([1, 2, 3, 4]));

        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
        });

        yield* adapter.sendTurn({
          threadId: session.threadId,
          ...(text ? { input: text } : {}),
          attachments: [attachment],
        });

        const createInput = harness.getLastCreateQueryInput();
        const promptMessage = yield* Effect.promise(() => readFirstPromptMessage(createInput));
        assert.isDefined(promptMessage);
        assert.deepEqual(promptMessage?.message.content, [
          ...(text ? [{ type: "text" as const, text }] : []),
          {
            type: "image",
            source: {
              type: "base64",
              media_type: "image/png",
              data: "AQIDBA==",
            },
          },
        ]);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect(
    "delivers file manifests on Claude sends and steers without widening permissions",
    () => {
      const baseDir = mkdtempSync(path.join(os.tmpdir(), "claude-file-attachments-"));
      const harness = makeHarness({ cwd: "/tmp/claude-file-project", baseDir });
      return Effect.gen(function* () {
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => rmSync(baseDir, { recursive: true, force: true })),
        );
        const adapter = yield* ClaudeAdapter;
        const { attachmentsDir } = yield* ServerConfig;
        const attachment = yield* Effect.promise(() =>
          storeFileAttachment({
            attachmentsDir,
            threadId: THREAD_ID,
            name: "reference.tex",
            mimeType: "text/plain",
            bytes: Buffer.from("PRIVATE_TEX_BODY_NOT_IN_INITIAL_PROMPT"),
          }),
        );
        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "approval-required",
          cwd: "/tmp/claude-file-project",
        });
        const turn = yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "inspect",
          attachments: [attachment],
        });
        yield* adapter.steerTurn({
          threadId: session.threadId,
          expectedTurnId: turn.turnId,
          input: "include this too",
          attachments: [attachment],
        });
        const messages = yield* Effect.promise(() =>
          readPromptMessages(harness.getLastCreateQueryInput(), 2),
        );
        for (const message of messages) {
          const serialized = encodeProviderJsonString(message.message.content);
          assert.include(serialized, "reference.tex");
          assert.include(serialized, ".provider.tex");
          assert.notInclude(serialized, "PRIVATE_TEX_BODY_NOT_IN_INITIAL_PROMPT");
          assert.notInclude(serialized, '"type":"document"');
        }
        assert.deepEqual(harness.getLastCreateQueryInput()?.options.additionalDirectories, [
          "/tmp/claude-file-project",
        ]);
        assert.deepEqual(harness.query.interruptCalls, []);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect("queues Claude steer input into the active streaming prompt", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      assert.equal(adapter.capabilities.liveSteer, "supported");

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "first prompt",
        attachments: [],
      });
      const steered = yield* adapter.steerTurn({
        threadId: session.threadId,
        expectedTurnId: turn.turnId,
        input: "follow-up while active",
        attachments: [],
      });

      assert.equal(steered.turnId, turn.turnId);
      const messages = yield* Effect.promise(() =>
        readPromptMessages(harness.getLastCreateQueryInput(), 2),
      );
      assert.equal(promptMessageText(messages[0]), "first prompt");
      assert.equal(promptMessageText(messages[1]), "follow-up while active");
      // Claude Code's interactive correction path is a streamed user message,
      // not an interrupt followed by a replacement turn. A regression here
      // would cancel the running tool, collapse Cafe's work log, and reset the
      // active-turn timer before Claude had incorporated the correction.
      assert.deepEqual(harness.query.interruptCalls, []);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  for (const nativeOwner of ["fresh-query", "retained-background"] as const)
    it.effect(
      `binds normal-start consumption to its exact durable input and primary native owner (${nativeOwner})`,
      () => {
        const harness = makeHarness();
        return Effect.gen(function* () {
          const adapter = yield* ClaudeAdapter;
          const events: ProviderRuntimeEvent[] = [];
          const boundaries = yield* Effect.forEach([0, 1, 2], () => Deferred.make<void>());
          const completions = yield* Effect.forEach([0, 1, 2], () => Deferred.make<void>());
          const retainedProgress = yield* Deferred.make<ProviderRuntimeEvent>();
          let boundaryIndex = 0;
          let completionIndex = 0;
          yield* Stream.runForEach(adapter.streamEvents, (event) => {
            events.push(event);
            if (
              event.type === "task.progress" &&
              event.payload.taskId === "retained-native-work" &&
              event.payload.summary === "Still running after root completion."
            )
              return Deferred.succeed(retainedProgress, event);
            if (event.type === "session.state.changed" && event.payload.reason === "status:active")
              return Deferred.succeed(boundaries[boundaryIndex++]!, undefined);
            if (event.type === "turn.completed")
              return Deferred.succeed(completions[completionIndex++]!, undefined);
            return Effect.void;
          }).pipe(Effect.forkChild);
          const receipts = () =>
            events.filter(
              (event) =>
                event.type === "task.progress" &&
                String(event.payload.taskId).startsWith("claude-turn-steer-processing:"),
            );
          const session = yield* adapter.startSession({
            threadId: THREAD_ID,
            provider: ProviderDriverKind.make("claudeAgent"),
            runtimeMode: "full-access",
          });
          const nativeSessionId = "claude-initial-input-owner";
          let oldUuid: string | undefined;
          let completedRootTurnId: TurnId | undefined;
          if (nativeOwner === "retained-background") {
            const warmup = yield* adapter.sendTurn({
              threadId: session.threadId,
              input: "start background work",
              attachments: [],
            });
            completedRootTurnId = warmup.turnId;
            oldUuid = (yield* Effect.promise(() =>
              readPromptMessages(harness.getLastCreateQueryInput(), 1),
            ))[0]?.uuid;
            if (!oldUuid) throw new Error("Expected the native warm-up input UUID.");
            emitWorkflowFixtureInit(harness.query, "2.1.321", nativeSessionId, [
              "msg_lifecycle_v1",
            ]);
            harness.query.emit({
              type: "system",
              subtype: "task_started",
              task_id: "retained-native-work",
              task_type: "local_agent",
              subagent_type: "reviewer",
              spawn_depth: 1,
              ambient: true,
              is_backgrounded: true,
              description: "Retained background work",
              session_id: nativeSessionId,
              uuid: "initial-background-task",
            } as unknown as SDKMessage);
            harness.query.emit({
              ...makeSuccessfulClaudeResult(nativeSessionId),
              uuid: "22800000-0000-4000-8000-000000000001",
              user_message_uuid: oldUuid,
            });
            yield* Deferred.await(completions[0]!);
            assert.equal((yield* adapter.listSessions())[0]?.status, "ready");
          }
          const queryInput = harness.getLastCreateQueryInput();
          const input = {
            threadId: session.threadId,
            messageId: MessageId.make("normal-start-follow-up"),
            intentSequence: 37,
            input: "continue the unfinished work",
            attachments: [],
          };
          // A foreground completion can beat the caller's steering snapshot.
          // Keep this one ordinary request on the same query, with the exact
          // successful predecessor and actual initialized native owner above.
          const turn = yield* completedRootTurnId === undefined
            ? adapter.sendTurn(input)
            : adapter.steerTurn({ ...input, expectedTurnId: completedRootTurnId });
          if (completedRootTurnId !== undefined) {
            assert.notEqual(turn.turnId, completedRootTurnId);
            // Completion authority is one-use and cannot retarget another
            // message once the new user root owns this query. The remaining
            // consumption/result checks also expose any secretly queued input.
            const repeated = yield* adapter
              .steerTurn({
                ...input,
                expectedTurnId: completedRootTurnId,
                messageId: MessageId.make("repeated-completed-root-follow-up"),
                intentSequence: 38,
                input: "must not follow the old predecessor twice",
              })
              .pipe(Effect.result);
            assert.equal(repeated._tag, "Failure");
            assert.equal((yield* adapter.listSessions())[0]?.activeTurnId, turn.turnId);
          }
          assert.equal(harness.getLastCreateQueryInput(), queryInput);
          const uuid = (yield* Effect.promise(() =>
            readPromptMessages(harness.getLastCreateQueryInput(), 1),
          ))[0]?.uuid;
          assert.isString(uuid);
          if (!uuid) throw new Error("Expected the actual UUID-stamped normal input.");
          const emitBoundary = (index: number) => {
            harness.query.emit({
              type: "system",
              subtype: "status",
              status: null,
              session_id: nativeSessionId,
              uuid: `initial-input-boundary-${index}`,
            } as unknown as SDKMessage);
            return Deferred.await(boundaries[index]!);
          };
          if (nativeOwner === "fresh-query") {
            // Queue admission and even an exact UUID before independent native
            // initialization cannot grant consumption or turn-retarget authority.
            harness.query.emit({
              type: "command_lifecycle",
              command_uuid: uuid,
              state: "started",
              session_id: nativeSessionId,
              uuid: "before-primary-init",
            } as unknown as SDKMessage);
            yield* emitBoundary(0);
            assert.equal(receipts().length, 0);
            emitWorkflowFixtureInit(harness.query, "2.1.321", nativeSessionId, [
              "msg_lifecycle_v1",
            ]);
          } else {
            // The previous root's UUID cannot settle this new durable input even
            // though the exact query/runtime and its background task are retained.
            harness.query.emit({
              type: "command_lifecycle",
              command_uuid: oldUuid,
              state: "started",
              session_id: nativeSessionId,
              uuid: "old-root-cannot-consume-new-input",
            } as unknown as SDKMessage);
            yield* emitBoundary(0);
            assert.equal(receipts().length, 0);
          }
          for (const extra of [
            { session_id: "foreign-native-owner" },
            { session_id: nativeSessionId, parent_tool_use_id: "child-tool" },
            { session_id: nativeSessionId, task_id: "child-task" },
            { session_id: nativeSessionId, command_uuid: "00000000-0000-4000-8000-000000000228" },
          ])
            harness.query.emit({
              type: "command_lifecycle",
              command_uuid: uuid,
              state: "started",
              uuid: "unowned-initial-input",
              ...extra,
            } as unknown as SDKMessage);
          yield* emitBoundary(1);
          assert.equal(receipts().length, 0);
          harness.query.emit({
            type: "command_lifecycle",
            command_uuid: uuid,
            state: "started",
            session_id: nativeSessionId,
            uuid: "primary-initial-input-consumed",
            // Native payloads cannot choose the source-owned delivery kind.
            usage: {
              deliveryKind: "live-steer",
              intentSequence: 999,
              messageId: "foreign-message",
            },
            deliveryKind: "live-steer",
          } as unknown as SDKMessage);
          yield* emitBoundary(2);
          const processing = receipts()[0];
          assert.equal(receipts().length, 1);
          if (!processing || processing.type !== "task.progress")
            throw new Error("Expected one native receipt.");
          assert.equal(processing.turnId, turn.turnId);
          assert.equal(processing.subagentRuntimeId, session.subagentRuntimeId);
          assert.deepEqual(processing.payload.usage, {
            provider: "claudeAgent",
            messageId: input.messageId,
            intentSequence: 37,
            deliveryKind: "turn-start",
            providerInstanceId: "claudeAgent",
            subagentRuntimeId: session.subagentRuntimeId,
          });
          // Exact repeated native evidence is one-shot. Root completion adds no
          // receipt and does not retire the separate retained background task.
          harness.query.emit({
            type: "command_lifecycle",
            command_uuid: uuid,
            state: "completed",
            session_id: nativeSessionId,
            uuid: "repeated-primary-consumption",
          } as unknown as SDKMessage);
          harness.query.emit({
            ...makeSuccessfulClaudeResult(nativeSessionId),
            uuid: "22800000-0000-4000-8000-000000000002",
            user_message_uuid: uuid,
          });
          yield* Deferred.await(completions[nativeOwner === "fresh-query" ? 0 : 1]!);
          assert.equal(receipts().length, 1);
          assert.equal((yield* adapter.listSessions())[0]?.status, "ready");
          if (nativeOwner === "retained-background") {
            const started = events.find(
              (event) =>
                event.type === "task.started" && event.payload.taskId === "retained-native-work",
            );
            if (!started || started.type !== "task.started")
              throw new Error("Expected exact retained work start.");
            const originalOwner = started.payload.subagent;
            assert.isDefined(originalOwner);
            harness.query.emit({
              type: "system",
              subtype: "task_progress",
              task_id: "retained-native-work",
              description: "Retained background work",
              subagent_type: "reviewer",
              summary: "Still running after root completion.",
              session_id: nativeSessionId,
              uuid: "retained-work-after-root",
            } as unknown as SDKMessage);
            const progress = yield* Deferred.await(retainedProgress);
            if (progress.type !== "task.progress")
              throw new Error("Expected native retained-work progress.");
            assert.equal(progress.subagentRuntimeId, session.subagentRuntimeId);
            assert.equal(progress.payload.subagent?.status, "active");
            assert.equal(progress.payload.subagent?.startedAt, originalOwner?.startedAt);
            assert.deepEqual(progress.payload.subagent?.taskControl, originalOwner?.taskControl);
            assert.isFalse(
              events.some(
                (event) =>
                  event.type === "task.completed" &&
                  event.payload.taskId === "retained-native-work",
              ),
            );
          }
          // Missing legacy attempt metadata cannot be upgraded by a native frame
          // spelling the new kind or repeating a prior attempt/message.
          yield* adapter.sendTurn({
            threadId: session.threadId,
            messageId: input.messageId,
            input: "legacy input without a durable sequence",
            attachments: [],
          });
          const legacyUuid = (yield* Effect.promise(() =>
            readPromptMessages(harness.getLastCreateQueryInput(), 1),
          ))[0]?.uuid;
          if (!legacyUuid) throw new Error("Expected the native legacy input UUID.");
          harness.query.emit({
            type: "command_lifecycle",
            command_uuid: legacyUuid,
            state: "started",
            session_id: nativeSessionId,
            uuid: "legacy-input-cannot-mint-retarget",
            usage: { deliveryKind: "turn-start", intentSequence: 37 },
          } as unknown as SDKMessage);
          harness.query.emit({
            ...makeSuccessfulClaudeResult(nativeSessionId),
            uuid: "22800000-0000-4000-8000-000000000003",
            user_message_uuid: legacyUuid,
          });
          yield* Deferred.await(completions[nativeOwner === "fresh-query" ? 1 : 2]!);
          assert.equal(receipts().length, 1);
          assert.deepEqual(harness.query.interruptCalls, []);
        }).pipe(
          Effect.provideService(Random.Random, makeDeterministicRandomService()),
          Effect.provide(harness.layer),
        );
      },
    );

  it.effect("keeps one Cafe turn active across a queued Claude follow-up", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const events: ProviderRuntimeEvent[] = [];
      const queuedBoundary = yield* Deferred.make<void>();
      const consumedBoundary = yield* Deferred.make<void>();
      const completedBoundary = yield* Deferred.make<void>();
      let statusBoundaryIndex = 0;
      yield* Stream.runForEach(adapter.streamEvents, (event) => {
        events.push(event);
        if (event.type === "session.state.changed" && event.payload.reason === "status:active")
          return Deferred.succeed(
            statusBoundaryIndex++ === 0 ? queuedBoundary : consumedBoundary,
            undefined,
          );
        if (event.type === "turn.completed") return Deferred.succeed(completedBoundary, undefined);
        return Effect.void;
      }).pipe(Effect.forkChild);
      const processingReceipts = () =>
        events
          .filter((event) => event.type === "task.progress")
          .filter((event) =>
            String(event.payload.taskId).startsWith("claude-turn-steer-processing:"),
          );
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      const runtimeId = session.subagentRuntimeId;
      assert.isString(runtimeId);
      assert.notEqual(runtimeId, "");

      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "finish the original task",
        attachments: [],
      });
      yield* adapter.steerTurn({
        threadId: session.threadId,
        expectedTurnId: turn.turnId,
        messageId: MessageId.make("queued-claude-follow-up"),
        intentSequence: 23,
        input: "incorporate this follow-up",
        attachments: [],
      });

      const messages = yield* Effect.promise(() =>
        readPromptMessages(harness.getLastCreateQueryInput(), 2),
      );
      const firstMessageUuid = messages[0]?.uuid;
      const followUpMessageUuid = messages[1]?.uuid;
      assert.isString(firstMessageUuid);
      assert.isString(followUpMessageUuid);
      if (firstMessageUuid === undefined || followUpMessageUuid === undefined) {
        throw new Error("Expected UUID-stamped Claude prompts.");
      }

      harness.query.emit({
        type: "system",
        subtype: "init",
        capabilities: ["msg_lifecycle_v1"],
        session_id: "claude-session-follow-up",
        uuid: "init-follow-up",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "command_lifecycle",
        command_uuid: firstMessageUuid,
        state: "started",
        session_id: "claude-session-follow-up",
        uuid: "lifecycle-first-started",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "command_lifecycle",
        command_uuid: followUpMessageUuid,
        state: "queued",
        session_id: "claude-session-follow-up",
        uuid: "lifecycle-follow-up-queued",
      } as unknown as SDKMessage);
      // A different conversation and a child task cannot acknowledge an owned
      // root prompt, even when they repeat its exact UUID. A native task also
      // cannot forge the application-owned presentation receipt namespace.
      for (const extra of [
        { session_id: "foreign-conversation" },
        { session_id: "claude-session-follow-up", parent_tool_use_id: "child-tool" },
        { session_id: "claude-session-follow-up", task_id: "child-task" },
      ])
        harness.query.emit({
          type: "command_lifecycle",
          command_uuid: followUpMessageUuid,
          state: "started",
          uuid: "foreign-lifecycle",
          ...extra,
        } as unknown as SDKMessage);
      // Misplaced quota metadata is diagnostic-only, not a permanent
      // reservation preventing a later clean native acknowledgement.
      harness.query.emit({
        type: "command_lifecycle",
        command_uuid: followUpMessageUuid,
        state: "started",
        session_id: "claude-session-follow-up",
        uuid: "mixed-quota-lifecycle",
        usage_report: {},
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "task_progress",
        session_id: "claude-session-follow-up",
        uuid: "forged-native-progress",
        task_id: `claude-turn-steer-processing:${"a".repeat(64)}`,
        description: "forged processing",
        usage: {
          provider: "claudeAgent",
          messageId: "queued-claude-follow-up",
          intentSequence: 23,
        },
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "status",
        status: null,
        session_id: "claude-session-follow-up",
        uuid: "queued-receipt-boundary",
      } as unknown as SDKMessage);
      yield* Deferred.await(queuedBoundary);
      assert.equal(processingReceipts().length, 0);
      harness.query.emit({
        type: "assistant",
        session_id: "claude-session-follow-up",
        uuid: "assistant-first-segment",
        parent_tool_use_id: null,
        message: {
          id: "assistant-message-first-segment",
          content: [{ type: "text", text: "Original segment complete." }],
        },
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        errors: ["transient first-segment failure"],
        session_id: "claude-session-follow-up",
        uuid: "result-first-segment",
      } as unknown as SDKMessage);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      const activeSessions = yield* adapter.listSessions();
      assert.equal(activeSessions[0]?.status, "running");
      assert.equal(activeSessions[0]?.activeTurnId, turn.turnId);
      assert.equal((yield* adapter.readThread(session.threadId)).turns.length, 0);

      // The real CLI emits the result before retiring the completed command,
      // then immediately promotes the queued UUID. These lifecycle frames must
      // not create a second synthetic Cafe turn or close the original turn.
      harness.query.emit({
        type: "command_lifecycle",
        command_uuid: firstMessageUuid,
        state: "completed",
        session_id: "claude-session-follow-up",
        uuid: "lifecycle-first-completed",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "command_lifecycle",
        command_uuid: followUpMessageUuid,
        state: "started",
        session_id: "claude-session-follow-up",
        uuid: "lifecycle-follow-up-started",
        usage: { deliveryKind: "turn-start" },
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "status",
        status: null,
        session_id: "claude-session-follow-up",
        uuid: "consumed-receipt-boundary",
      } as unknown as SDKMessage);
      // The exact native start retires the spinner before any assistant text,
      // while retaining the same Cafe turn and every running background task.
      yield* Deferred.await(consumedBoundary);
      const processing = processingReceipts()[0];
      assert.isDefined(processing);
      if (!processing) throw new Error("Expected the exact native-consumption receipt.");
      assert.match(
        String(processing.payload.taskId),
        /^claude-turn-steer-processing:[a-f0-9]{64}$/u,
      );
      assert.equal(processing.turnId, turn.turnId);
      assert.equal(processing.payload.visibility, "ambient");
      assert.equal(
        processing.payload.description,
        "Claude began processing the submitted follow-up.",
      );
      assert.equal(processing.subagentRuntimeId, runtimeId);
      assert.deepEqual(processing.payload.usage, {
        provider: "claudeAgent",
        messageId: "queued-claude-follow-up",
        intentSequence: 23,
        providerInstanceId: "claudeAgent",
        subagentRuntimeId: runtimeId,
      });
      assert.equal((yield* adapter.listSessions())[0]?.activeTurnId, turn.turnId);
      harness.query.emit({
        type: "assistant",
        session_id: "claude-session-follow-up",
        uuid: "assistant-follow-up-segment",
        parent_tool_use_id: null,
        message: {
          id: "assistant-message-follow-up-segment",
          content: [{ type: "text", text: "Follow-up incorporated." }],
        },
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "claude-session-follow-up",
        uuid: "result-follow-up-segment",
        user_message_uuid: followUpMessageUuid,
      } as unknown as SDKMessage);
      yield* Deferred.await(completedBoundary);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      const completedSessions = yield* adapter.listSessions();
      assert.equal(completedSessions[0]?.status, "ready");
      assert.equal(completedSessions[0]?.activeTurnId, undefined);
      const snapshot = yield* adapter.readThread(session.threadId);
      assert.equal(snapshot.turns.length, 1);
      assert.equal(snapshot.turns[0]?.id, turn.turnId);
      assert.equal(snapshot.turns[0]?.items.length, 2);
      assert.equal(processingReceipts().length, 1);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "keeps opaque wakeup metadata subordinate to exact Claude command and result ownership",
    () => {
      const harness = makeHarness({ nativeVersion: "2.1.308", environment: {} });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const events: ProviderRuntimeEvent[] = [];
        const firstBoundary = yield* Deferred.make<void>();
        const promotedBoundary = yield* Deferred.make<void>();
        const lateBoundary = yield* Deferred.make<void>();
        const completed = yield* Deferred.make<void>();
        const boundaries = [firstBoundary, promotedBoundary, lateBoundary];
        let boundaryIndex = 0;
        yield* Stream.runForEach(adapter.streamEvents, (event) => {
          events.push(event);
          if (event.type === "turn.completed") return Deferred.succeed(completed, undefined);
          if (event.type === "session.state.changed" && event.payload.reason === "status:active") {
            const boundary = boundaries[boundaryIndex++];
            if (boundary) return Deferred.succeed(boundary, undefined);
          }
          return Effect.void;
        }).pipe(Effect.forkChild);
        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
        });
        const turn = yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "original task",
        });
        yield* adapter.steerTurn({
          threadId: session.threadId,
          expectedTurnId: turn.turnId,
          input: "owned queued follow-up",
        });
        const messages = yield* Effect.promise(() =>
          readPromptMessages(harness.getLastCreateQueryInput(), 2),
        );
        const firstUuid = messages[0]?.uuid;
        const followUpUuid = messages[1]?.uuid;
        if (!firstUuid || !followUpUuid) throw new Error("Expected UUID-stamped Claude prompts.");
        const foreignUuid = "a4000000-0000-4000-8000-000000000001";
        const nativeSessionId = "claude-session-opaque-wakeup";
        assert.notEqual(firstUuid, followUpUuid);
        assert.notEqual(firstUuid, foreignUuid);
        assert.notEqual(followUpUuid, foreignUuid);
        harness.query.emit({
          type: "system",
          subtype: "init",
          capabilities: ["msg_lifecycle_v1", "lifecycle_wakeup_source_v1"],
          claude_code_version: "2.1.308",
          session_id: nativeSessionId,
          uuid: "b4000000-0000-4000-8000-000000000004",
        } as unknown as SDKMessage);
        // SDK 0.3.307 documents these field names, but the verified 0.3.308 Node
        // declarations still omit command_lifecycle and their value grammar.
        // These deliberately opaque sentinels are NOT claimed to be valid native
        // scheduled-wakeup shapes. Even embedded known IDs must not override the
        // outer command UUID, invent input, or become an acknowledgement.
        // https://github.com/anthropics/claude-agent-sdk-typescript/releases/tag/v0.3.307
        const opaqueMetadata = {
          wakeup_source: { command_uuid: firstUuid, fixtureOnly: true },
          scheduled_for: { command_uuid: followUpUuid, fixtureOnly: true },
        };
        for (const [commandUuid, uuid] of [
          [firstUuid, "known-wakeup-start"],
          [foreignUuid, "foreign-wakeup-start"],
        ] as const) {
          harness.query.emit({
            type: "command_lifecycle",
            command_uuid: commandUuid,
            state: "started",
            session_id: nativeSessionId,
            uuid,
            ...opaqueMetadata,
          } as unknown as SDKMessage);
        }
        harness.query.emit({
          ...makeSuccessfulClaudeResult(nativeSessionId),
          uuid: "b4000000-0000-4000-8000-000000000005",
          user_message_uuid: firstUuid,
        } as SDKMessage);
        // A neutral status frame follows the original FIFO stream handling. Its
        // actual received event proves the preceding batch finished processing;
        // mock emission or a scheduler yield would not establish that boundary.
        harness.query.emit({
          type: "system",
          subtype: "status",
          status: null,
          session_id: nativeSessionId,
          uuid: "b4000000-0000-4000-8000-000000000001",
        } as SDKMessage);
        yield* Deferred.await(firstBoundary);
        assert.equal((yield* adapter.listSessions())[0]?.activeTurnId, turn.turnId);
        assert.equal((yield* adapter.readThread(session.threadId)).turns.length, 0);
        assert.equal(events.filter((event) => event.type === "turn.completed").length, 0);

        harness.query.emit({
          type: "command_lifecycle",
          command_uuid: followUpUuid,
          state: "started",
          session_id: nativeSessionId,
          uuid: "known-later-wakeup-start",
          ...opaqueMetadata,
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "command_lifecycle",
          command_uuid: followUpUuid,
          state: "completed",
          session_id: nativeSessionId,
          uuid: "known-later-wakeup-completed",
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "system",
          subtype: "status",
          status: null,
          session_id: nativeSessionId,
          uuid: "b4000000-0000-4000-8000-000000000002",
        } as SDKMessage);
        yield* Deferred.await(promotedBoundary);
        // The owned start must retire the OLD deferred result, not the current
        // Cafe turn. Its terminal lifecycle alone is not the later result ACK.
        assert.equal((yield* adapter.listSessions())[0]?.activeTurnId, turn.turnId);
        assert.equal((yield* adapter.readThread(session.threadId)).turns.length, 0);
        assert.equal(events.filter((event) => event.type === "turn.completed").length, 0);
        harness.query.emit({
          ...makeSuccessfulClaudeResult(nativeSessionId),
          uuid: "b4000000-0000-4000-8000-000000000006",
          user_message_uuid: followUpUuid,
        } as SDKMessage);
        yield* Deferred.await(completed);
        // The foreign started UUID is deliberately still uncompleted here. If
        // metadata had minted queue authority, this exact result could not close.
        harness.query.emit({
          type: "command_lifecycle",
          command_uuid: foreignUuid,
          state: "completed",
          session_id: nativeSessionId,
          uuid: "foreign-wakeup-completed",
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "system",
          subtype: "status",
          status: null,
          session_id: nativeSessionId,
          uuid: "b4000000-0000-4000-8000-000000000003",
        } as SDKMessage);
        yield* Deferred.await(lateBoundary);
        const snapshot = yield* adapter.readThread(session.threadId);
        assert.equal(snapshot.turns.length, 1);
        assert.equal(snapshot.turns[0]?.id, turn.turnId);
        assert.equal((yield* adapter.listSessions())[0]?.status, "ready");
        assert.equal((yield* adapter.listSessions())[0]?.activeTurnId, undefined);
        assert.equal(events.filter((event) => event.type === "turn.started").length, 1);
        assert.equal(events.filter((event) => event.type === "turn.completed").length, 1);
        assert.equal(harness.createInputs.length, 1);
        assert.deepEqual(harness.query.interruptCalls, []);
        assert.deepEqual(harness.query.cancelAsyncMessageCalls, []);
        assert.equal(harness.query.closeCalls, 0);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("keeps the turn active when Claude reports another queued turn", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "first prompt",
        attachments: [],
      });
      const [firstMessage] = yield* Effect.promise(() =>
        readPromptMessages(harness.getLastCreateQueryInput(), 1),
      );
      if (firstMessage?.uuid === undefined) {
        throw new Error("Expected a UUID-stamped Claude prompt.");
      }

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        queued_turn_count: 1,
        user_message_uuid: firstMessage.uuid,
        session_id: "claude-session-provider-queued-turn",
        uuid: "result-before-provider-queued-turn",
      } as unknown as SDKMessage);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      const activeSession = (yield* adapter.listSessions())[0];
      assert.equal(activeSession?.status, "running");
      assert.equal(activeSession?.activeTurnId, turn.turnId);
      assert.equal((yield* adapter.readThread(session.threadId)).turns.length, 0);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        queued_turn_count: 0,
        session_id: "claude-session-provider-queued-turn",
        uuid: "result-provider-queue-drained",
      } as unknown as SDKMessage);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      const completedSession = (yield* adapter.listSessions())[0];
      assert.equal(completedSession?.status, "ready");
      assert.equal(completedSession?.activeTurnId, undefined);
      assert.equal((yield* adapter.readThread(session.threadId)).turns.length, 1);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("completes one Cafe turn for a coalesced Claude follow-up batch", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "first batch message",
        attachments: [],
      });
      yield* adapter.steerTurn({
        threadId: session.threadId,
        expectedTurnId: turn.turnId,
        input: "coalesced follow-up",
        attachments: [],
      });

      const messages = yield* Effect.promise(() =>
        readPromptMessages(harness.getLastCreateQueryInput(), 2),
      );
      const firstMessageUuid = messages[0]?.uuid;
      const followUpMessageUuid = messages[1]?.uuid;
      if (firstMessageUuid === undefined || followUpMessageUuid === undefined) {
        throw new Error("Expected UUID-stamped Claude prompts.");
      }

      // Claude can dequeue several queued UUIDs into one model turn. Both
      // lifecycle entries become started before the shared assistant/result
      // segment, and the non-representative UUID completes afterward.
      for (const [commandUuid, uuid] of [
        [firstMessageUuid, "lifecycle-coalesced-first-started"],
        [followUpMessageUuid, "lifecycle-coalesced-follow-up-started"],
      ] as const) {
        harness.query.emit({
          type: "command_lifecycle",
          command_uuid: commandUuid,
          state: "started",
          session_id: "claude-session-coalesced-follow-up",
          uuid,
        } as unknown as SDKMessage);
      }
      harness.query.emit({
        type: "assistant",
        session_id: "claude-session-coalesced-follow-up",
        uuid: "assistant-coalesced-follow-up",
        parent_tool_use_id: null,
        message: {
          id: "assistant-message-coalesced-follow-up",
          content: [{ type: "text", text: "Both messages handled together." }],
        },
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "claude-session-coalesced-follow-up",
        uuid: "result-coalesced-follow-up",
        user_message_uuid: firstMessageUuid,
      } as unknown as SDKMessage);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      assert.equal((yield* adapter.listSessions())[0]?.status, "running");

      harness.query.emit({
        type: "command_lifecycle",
        command_uuid: followUpMessageUuid,
        state: "completed",
        session_id: "claude-session-coalesced-follow-up",
        uuid: "lifecycle-coalesced-follow-up-completed",
      } as unknown as SDKMessage);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      const completedSessions = yield* adapter.listSessions();
      assert.equal(completedSessions[0]?.status, "ready");
      assert.equal(completedSessions[0]?.activeTurnId, undefined);
      const snapshot = yield* adapter.readThread(session.threadId);
      assert.equal(snapshot.turns.length, 1);
      assert.equal(snapshot.turns[0]?.id, turn.turnId);
      assert.equal(snapshot.turns[0]?.items.length, 1);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "tracks Claude command lifecycle and cancels only Cafe-owned interrupt survivors",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const events: ProviderRuntimeEvent[] = [];
        const beforeInterruptBoundary = yield* Deferred.make<void>();
        const cancelledBoundary = yield* Deferred.make<void>();
        let statusBoundaryIndex = 0;
        yield* Stream.runForEach(adapter.streamEvents, (event) => {
          events.push(event);
          return event.type === "session.state.changed" && event.payload.reason === "status:active"
            ? Deferred.succeed(
                statusBoundaryIndex++ === 0 ? beforeInterruptBoundary : cancelledBoundary,
                undefined,
              )
            : Effect.void;
        }).pipe(Effect.forkChild);
        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
        });
        const runtimeId = session.subagentRuntimeId;
        assert.isString(runtimeId);
        assert.notEqual(runtimeId, "");

        const turn = yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "first prompt",
          attachments: [],
        });
        yield* adapter.steerTurn({
          threadId: session.threadId,
          expectedTurnId: turn.turnId,
          input: "queued steer",
          attachments: [],
        });

        const messages = yield* Effect.promise(() =>
          readPromptMessages(harness.getLastCreateQueryInput(), 2),
        );
        const firstMessageUuid = messages[0]?.uuid;
        const steerMessageUuid = messages[1]?.uuid;
        assert.isString(firstMessageUuid);
        assert.isString(steerMessageUuid);
        assert.notEqual(firstMessageUuid, steerMessageUuid);
        if (firstMessageUuid === undefined || steerMessageUuid === undefined) {
          throw new Error("Expected Cafe to UUID-stamp both Claude prompt messages.");
        }

        harness.query.emit({
          type: "system",
          subtype: "init",
          session_id: "claude-session-lifecycle",
          uuid: "command-lifecycle-primary-init",
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "command_lifecycle",
          command_uuid: firstMessageUuid,
          state: "started",
          uuid: "command-lifecycle-started",
          session_id: "claude-session-lifecycle",
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "command_lifecycle",
          command_uuid: steerMessageUuid,
          state: "queued",
          uuid: "command-lifecycle-queued",
          session_id: "claude-session-lifecycle",
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "system",
          subtype: "status",
          status: null,
          session_id: "claude-session-lifecycle",
          uuid: "lifecycle-before-interrupt-boundary",
        } as unknown as SDKMessage);
        // This received FIFO event proves init/start/queued handling finished
        // before the original interrupt; mock emit or scheduler yields do not.
        yield* Deferred.await(beforeInterruptBoundary);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        harness.query.interruptResponse = {
          still_queued: [steerMessageUuid, "claude-internal-command"],
        };
        yield* adapter.interruptTurn(session.threadId, turn.turnId);

        assert.equal(harness.query.interruptCalls.length, 1);
        assert.deepEqual(harness.query.cancelAsyncMessageCalls, [steerMessageUuid]);
        assert.equal(harness.query.closeCalls, 0);

        // Admit a fresh lease AFTER the original API cancellation assertions.
        // Reusing the already-cancelled input would only test API cleanup and
        // could not expose native cancellation followed by a late ACK.
        yield* adapter.steerTurn({
          threadId: session.threadId,
          expectedTurnId: turn.turnId,
          messageId: MessageId.make("native-cancelled-claude-follow-up"),
          intentSequence: 41,
          input: "cancel this native follow-up",
          attachments: [],
        });
        const [cancelledMessage] = yield* Effect.promise(() =>
          readPromptMessages(harness.getLastCreateQueryInput(), 1),
        );
        if (!cancelledMessage?.uuid) throw new Error("Expected a fresh native follow-up UUID.");
        assert.equal(promptMessageText(cancelledMessage), "cancel this native follow-up");
        assert.notEqual(cancelledMessage.uuid, firstMessageUuid);
        assert.notEqual(cancelledMessage.uuid, steerMessageUuid);
        harness.query.emit({
          type: "command_lifecycle",
          command_uuid: cancelledMessage.uuid,
          state: "cancelled",
          session_id: "claude-session-lifecycle",
          uuid: "native-cancelled-follow-up",
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "command_lifecycle",
          command_uuid: cancelledMessage.uuid,
          state: "completed",
          session_id: "claude-session-lifecycle",
          uuid: "late-completed-cancelled-follow-up",
        } as unknown as SDKMessage);
        harness.query.emit({
          ...makeSuccessfulClaudeResult("claude-session-lifecycle"),
          user_message_uuid: cancelledMessage.uuid,
          user_message_uuids: [cancelledMessage.uuid],
        } as SDKMessage);
        harness.query.emit({
          type: "system",
          subtype: "status",
          status: null,
          session_id: "claude-session-lifecycle",
          uuid: "cancelled-follow-up-boundary",
        } as unknown as SDKMessage);
        yield* Deferred.await(cancelledBoundary);
        assert.deepEqual(
          events.filter(
            (event) =>
              event.type === "task.progress" &&
              String(event.payload.taskId).startsWith("claude-turn-steer-processing:"),
          ),
          [],
        );
        const current = (yield* adapter.listSessions())[0];
        assert.equal(current?.activeTurnId, turn.turnId);
        assert.equal(current?.subagentRuntimeId, runtimeId);
        assert.equal(harness.query.interruptCalls.length, 1);
        assert.deepEqual(harness.query.cancelAsyncMessageCalls, [steerMessageUuid]);
        assert.equal(harness.createInputs.length, 1);
        assert.equal(harness.query.closeCalls, 0);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("acknowledges only a known first-reply UUID before the result arrives", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "first prompt",
        attachments: [],
      });
      yield* adapter.steerTurn({
        threadId: session.threadId,
        expectedTurnId: turn.turnId,
        input: "queued steer",
        attachments: [],
      });
      const messages = yield* Effect.promise(() =>
        readPromptMessages(harness.getLastCreateQueryInput(), 2),
      );
      const firstUuid = messages[0]?.uuid;
      const steerUuid = messages[1]?.uuid;
      assert.isString(firstUuid);
      assert.isString(steerUuid);
      if (!firstUuid || !steerUuid) throw new Error("Expected UUID-stamped prompts.");

      // Unknown provider input must not create lifecycle state. The following
      // known UUID then marks the steer as started, allowing an uncorrelated
      // result to retire exactly that prompt before terminal result metadata.
      for (const [uuid, userMessageUuid] of [
        ["unknown-first-reply", "provider-owned-unknown-uuid"],
        ["known-first-reply", steerUuid],
      ] as const) {
        harness.query.emit({
          type: "stream_event",
          session_id: "claude-session-first-reply-ack",
          uuid,
          parent_tool_use_id: null,
          user_message_uuid: userMessageUuid,
          event: { type: "message_start", message: { id: `message-${uuid}` } },
        } as unknown as SDKMessage);
      }
      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        queued_turn_count: 1,
        session_id: "claude-session-first-reply-ack",
        uuid: "uncorrelated-result-after-first-reply",
      } as unknown as SDKMessage);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      harness.query.interruptResponse = { still_queued: [] };
      yield* adapter.interruptTurn(session.threadId, turn.turnId);
      assert.deepEqual(harness.query.cancelAsyncMessageCalls, [firstUuid]);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  for (const subtype of ["success", "error_during_execution"] as const) {
    it.effect(`retires every answered prompt from a merged Claude ${subtype} result`, () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const events: ProviderRuntimeEvent[] = [];
        const mergedBoundary = yield* Deferred.make<void>();
        const replayBoundary = yield* Deferred.make<void>();
        const completedBoundary = yield* Deferred.make<void>();
        let boundaryIndex = 0;
        yield* Stream.runForEach(adapter.streamEvents, (event) => {
          events.push(event);
          if (event.type === "session.state.changed" && event.payload.reason === "status:active")
            return Deferred.succeed(
              boundaryIndex++ === 0 ? mergedBoundary : replayBoundary,
              undefined,
            );
          if (event.type === "turn.completed")
            return Deferred.succeed(completedBoundary, undefined);
          return Effect.void;
        }).pipe(Effect.forkChild);
        const processingReceipts = () =>
          events
            .filter((event) => event.type === "task.progress")
            .filter((event) =>
              String(event.payload.taskId).startsWith("claude-turn-steer-processing:"),
            );
        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
        });
        const runtimeId = session.subagentRuntimeId;
        assert.isString(runtimeId);
        assert.notEqual(runtimeId, "");
        const turn = yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "original task",
          attachments: [],
        });
        for (const [index, input] of [
          "folded into the current reply",
          "wait for the next reply",
        ].entries()) {
          yield* adapter.steerTurn({
            threadId: session.threadId,
            expectedTurnId: turn.turnId,
            messageId: MessageId.make(
              index === 0 ? "merged-claude-follow-up" : "pending-claude-follow-up",
            ),
            intentSequence: index + 31,
            input,
            attachments: [],
          });
        }
        const messages = yield* Effect.promise(() =>
          readPromptMessages(harness.getLastCreateQueryInput(), 3),
        );
        const [first, folded, pending] = messages.map((message) => message.uuid);
        if (!first || !folded || !pending) throw new Error("Expected UUID-stamped prompts.");
        harness.query.emit({
          type: "system",
          subtype: "init",
          session_id: "claude-merged-prompts",
          uuid: "merged-prompts-init",
        } as unknown as SDKMessage);

        // No command_lifecycle frames arrive. The result itself is authoritative
        // for the merged/folded inputs, but cannot retire the unconsumed steer.
        const result = {
          type: "result",
          subtype,
          is_error: subtype !== "success",
          errors: subtype === "success" ? [] : ["Recoverable response-segment error"],
          session_id: "claude-merged-prompts",
          uuid: "merged-result",
          user_message_uuid: folded,
          user_message_uuids: [first, folded, folded, "provider-owned-unknown-uuid"],
        } as unknown as SDKMessage;
        harness.query.emit(result);
        harness.query.emit({
          type: "system",
          subtype: "status",
          status: null,
          session_id: "claude-merged-prompts",
          uuid: "merged-result-boundary",
        } as unknown as SDKMessage);
        yield* Deferred.await(mergedBoundary);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        assert.equal((yield* adapter.listSessions())[0]?.activeTurnId, turn.turnId);
        assert.equal((yield* adapter.readThread(session.threadId)).turns.length, 0);
        assert.equal(processingReceipts().length, 1);
        assert.deepEqual(
          processingReceipts().map((event) => event.payload.usage),
          [
            {
              provider: "claudeAgent",
              messageId: "merged-claude-follow-up",
              intentSequence: 31,
              providerInstanceId: "claudeAgent",
              subagentRuntimeId: runtimeId,
            },
          ],
        );

        // A delayed replay of already-retired correlation must not fall back
        // to consuming the next submitted prompt.
        harness.query.emit(result);
        harness.query.emit({
          type: "system",
          subtype: "status",
          status: null,
          session_id: "claude-merged-prompts",
          uuid: "replayed-result-boundary",
        } as unknown as SDKMessage);
        yield* Deferred.await(replayBoundary);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        assert.equal((yield* adapter.listSessions())[0]?.status, "running");
        assert.equal(processingReceipts().length, 1);

        harness.query.emit({
          type: "result",
          subtype: "success",
          is_error: false,
          session_id: "claude-merged-prompts",
          uuid: "pending-result",
          user_message_uuid: pending,
          user_message_uuids: [pending],
        } as unknown as SDKMessage);
        yield* Deferred.await(completedBoundary);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        const completed = (yield* adapter.listSessions())[0];
        assert.equal(completed?.status, "ready");
        assert.equal(completed?.activeTurnId, undefined);
        const snapshot = yield* adapter.readThread(session.threadId);
        assert.equal(snapshot.turns.length, 1);
        assert.equal(snapshot.turns[0]?.id, turn.turnId);
        assert.deepEqual(
          processingReceipts().map((event) => ({
            turnId: event.turnId,
            usage: event.payload.usage,
          })),
          [
            {
              turnId: turn.turnId,
              usage: {
                provider: "claudeAgent",
                messageId: "merged-claude-follow-up",
                intentSequence: 31,
                providerInstanceId: "claudeAgent",
                subagentRuntimeId: runtimeId,
              },
            },
            {
              turnId: turn.turnId,
              usage: {
                provider: "claudeAgent",
                messageId: "pending-claude-follow-up",
                intentSequence: 32,
                providerInstanceId: "claudeAgent",
                subagentRuntimeId: runtimeId,
              },
            },
          ],
        );
        assert.deepEqual(
          processingReceipts().map((event) => event.subagentRuntimeId),
          [runtimeId, runtimeId],
        );
        assert.deepEqual(harness.query.interruptCalls, []);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    });
  }

  it.effect(
    "correlates merged primary prompts from assistant and stream_event frames while ignoring nested frames",
    () => {
      const harness = makeHarness({ newQueryPerSession: true });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        for (const frameType of ["assistant", "stream_event"] as const) {
          for (const nested of [false, true]) {
            const session = yield* adapter.startSession({
              threadId: THREAD_ID,
              provider: ProviderDriverKind.make("claudeAgent"),
              runtimeMode: "full-access",
            });
            const query = harness.queries.at(-1)!;
            const turn = yield* adapter.sendTurn({
              threadId: session.threadId,
              input: "not acknowledged by this reply",
              attachments: [],
            });
            for (const input of ["first merged prompt", "last merged prompt"]) {
              yield* adapter.steerTurn({
                threadId: session.threadId,
                expectedTurnId: turn.turnId,
                input,
                attachments: [],
              });
            }
            const messages = yield* Effect.promise(() =>
              readPromptMessages(harness.getLastCreateQueryInput(), 3),
            );
            const [first, merged, representative] = messages.map((message) => message.uuid);
            if (!first || !merged || !representative) throw new Error("Expected prompt UUIDs.");
            query.emit({
              type: frameType,
              session_id: "claude-merged-reply",
              uuid: "first-reply",
              parent_tool_use_id: nested ? "subagent-tool" : null,
              user_message_uuid: representative,
              user_message_uuids: [merged, representative],
              ...(frameType === "assistant"
                ? { message: { id: "reply", content: [] } }
                : { event: { type: "message_start", message: { id: "reply" } } }),
            } as unknown as SDKMessage);
            query.emit({
              type: "result",
              subtype: "success",
              is_error: false,
              queued_turn_count: 1,
              session_id: "claude-merged-reply",
              uuid: "uncorrelated-result",
            } as unknown as SDKMessage);
            yield* Effect.yieldNow;
            yield* Effect.yieldNow;

            query.interruptResponse = { still_queued: [first, merged, representative] };
            yield* adapter.interruptTurn(session.threadId, turn.turnId);
            assert.deepEqual(
              query.cancelAsyncMessageCalls,
              nested ? [merged, representative] : [first, representative],
            );
            yield* adapter.stopSession(session.threadId);
          }
        }
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect(
    "does not retire unrelated prompts from unknown, malformed, empty or over-limit batch correlations",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
        });
        const turn = yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "must remain pending",
          attachments: [],
        });
        const [message] = yield* Effect.promise(() =>
          readPromptMessages(harness.getLastCreateQueryInput(), 1),
        );
        if (!message?.uuid) throw new Error("Expected prompt UUID.");
        const foreignUuid = "ffffffff-ffff-4fff-8fff-ffffffffffff";
        for (const batch of [
          [foreignUuid],
          [null, 42, { uuid: message.uuid }, ` ${message.uuid}`, "x".repeat(10000)],
          [],
          [...Array<string>(64).fill(foreignUuid), message.uuid],
        ]) {
          harness.query.emit({
            type: "result",
            subtype: "success",
            is_error: false,
            session_id: "claude-untrusted-correlation",
            uuid: "uncorrelated-result",
            user_message_uuids: batch,
          } as unknown as SDKMessage);
        }
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        assert.equal((yield* adapter.listSessions())[0]?.activeTurnId, turn.turnId);
        harness.query.interruptResponse = { still_queued: [message.uuid, foreignUuid] };
        yield* adapter.interruptTurn(session.threadId, turn.turnId);
        assert.deepEqual(harness.query.cancelAsyncMessageCalls, [message.uuid]);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("treats correlated thinking as a new segment without completing it early", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "initial prompt",
        attachments: [],
      });
      yield* adapter.steerTurn({
        threadId: session.threadId,
        expectedTurnId: turn.turnId,
        input: "later segment",
        attachments: [],
      });
      const messages = yield* Effect.promise(() =>
        readPromptMessages(harness.getLastCreateQueryInput(), 2),
      );
      const [first, later] = messages.map((message) => message.uuid);
      if (!first || !later) throw new Error("Expected prompt UUIDs.");
      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        session_id: "claude-thinking-correlation",
        uuid: "earlier-result",
        user_message_uuid: first,
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "thinking_tokens",
        estimated_tokens: 50,
        estimated_tokens_delta: 50,
        session_id: "claude-thinking-correlation",
        uuid: "later-thinking",
        user_message_uuid: later,
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "command_lifecycle",
        command_uuid: later,
        state: "completed",
        session_id: "claude-thinking-correlation",
        uuid: "later-command-completed",
      } as unknown as SDKMessage);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      assert.equal((yield* adapter.listSessions())[0]?.activeTurnId, turn.turnId);
      assert.equal((yield* adapter.readThread(session.threadId)).turns.length, 0);
      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        session_id: "claude-thinking-correlation",
        uuid: "later-result",
        user_message_uuid: later,
      } as unknown as SDKMessage);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      assert.equal((yield* adapter.listSessions())[0]?.status, "ready");
      assert.equal((yield* adapter.readThread(session.threadId)).turns.length, 1);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "ignores unowned requesting statuses across primary init, reset and replacement",
    () => {
      const harness = makeHarness({ newQueryPerSession: true });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const session = { threadId: THREAD_ID, runtimeMode: "full-access" } as const;
        const events: ProviderRuntimeEvent[] = [];
        const barriers = yield* Effect.forEach([0, 1], () => Deferred.make<void>());
        let boundary = 0;
        yield* Stream.runForEach(adapter.streamEvents, (event) => {
          events.push(event);
          if (event.type === "session.state.changed" && event.payload.reason === "status:active")
            return Deferred.succeed(barriers[boundary++]!, undefined);
          return Effect.void;
        }).pipe(Effect.forkChild);
        const native = "71000000-0000-4000-8000-000000000355";
        const next = "71000000-0000-4000-8000-000000000356";
        const request = {
          type: "system",
          subtype: "status",
          status: "requesting",
          session_id: native,
          uuid: "71000000-0000-4000-8000-000000000357",
        } satisfies SDKMessage;
        yield* adapter.startSession(session);
        const query = harness.queries[0]!;
        query.emit(request);
        emitWorkflowFixtureInit(query, "2.1.353", native);
        for (const scope of [
          { parent_tool_use_id: "child" },
          { task_id: "child" },
          { agent_id: "child" },
          { parent_task_id: "child" },
          { run_id: "child" },
          { subagent_id: "child" },
          { session_id: "foreign" },
        ])
          query.emit({ ...request, ...scope });
        query.emit({
          type: "conversation_reset",
          session_id: native,
          new_conversation_id: next,
          uuid: "71000000-0000-4000-8000-000000000358",
        } as unknown as SDKMessage);
        query.emit(request);
        query.emit({ ...request, session_id: next });
        query.emit({ ...request, status: null, session_id: next });
        yield* Deferred.await(barriers[0]!);
        assert.isUndefined((yield* adapter.listSessions())[0]?.activeTurnId);
        yield* adapter.stopSession(THREAD_ID);
        yield* adapter.startSession(session);
        const replacement = harness.queries[1]!;
        replacement.emit(request);
        replacement.emit({ ...request, status: null });
        yield* Deferred.await(barriers[1]!);
        assert.isUndefined((yield* adapter.listSessions())[0]?.activeTurnId);
        assert.isFalse(
          events.some(
            (event) =>
              event.type === "turn.started" ||
              (event.type === "session.state.changed" &&
                (event.payload.reason === "status:requesting" ||
                  event.payload.state === "running")),
          ),
        );
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect("reconciles only ordinary sends against an already awake Claude query", () => {
    const harness = makeHarness({ nativeVersion: "2.1.353", environment: {} });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        runtimeMode: "full-access",
      });
      const started = yield* adapter.streamEvents.pipe(
        Stream.filter((event) => event.type === "turn.started"),
        Stream.runHead,
        Effect.forkChild,
      );
      emitWorkflowFixtureInit(harness.query, "2.1.353");
      emitWorkflowFixtureSystemMessage(harness.query, "status", { status: "requesting" });
      const first = yield* Fiber.join(started);
      if (first._tag === "None" || !first.value.turnId) throw new Error("Missing background turn.");
      const target = first.value.turnId;
      for (const policy of [
        { allowActiveTurnSteerFallback: false },
        { inputOrigin: "scheduled" },
        { deliveryPriority: "now" },
      ] as const) {
        const result = yield* adapter
          .sendTurn({
            threadId: THREAD_ID,
            input: "Must not join a background turn",
            ...policy,
          })
          .pipe(Effect.result);
        assert.equal(result._tag, "Failure");
        assert.equal((yield* adapter.listSessions())[0]?.activeTurnId, target);
      }
      const accepted = yield* adapter.sendTurn({ threadId: THREAD_ID, input: "Ordinary input" });
      assert.equal(accepted.turnId, target);
      assert.equal(accepted.claudeBackgroundSteerRuntimeId, session.subagentRuntimeId);
      const prompt = yield* Effect.promise(() =>
        readFirstPromptMessage(harness.getLastCreateQueryInput()),
      );
      assert.equal(promptMessageText(prompt), "Ordinary input");
      assert.deepEqual(harness.query.interruptCalls, []);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("keeps a single target when Claude wakes during attachment preparation", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "claude-background-" });
      const reading = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const harness = makeHarness({
        baseDir,
        cwd: baseDir,
        readAttachmentFile: () =>
          Deferred.succeed(reading, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as(Uint8Array.from([1, 2, 3, 4])),
          ),
      });
      yield* Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const initialized = yield* Deferred.make<void>();
        const requesting = yield* Deferred.make<ProviderRuntimeEvent>();
        const starts: ProviderRuntimeEvent[] = [];
        yield* Stream.runForEach(adapter.streamEvents, (event) => {
          if (event.type === "turn.started") starts.push(event);
          if (event.type === "session.configured") return Deferred.succeed(initialized, undefined);
          if (
            event.type === "session.state.changed" &&
            event.payload.reason === "status:requesting"
          )
            return Deferred.succeed(requesting, event);
          return Effect.void;
        }).pipe(Effect.forkChild);
        yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "full-access" });
        emitWorkflowFixtureInit(harness.query, "2.1.353");
        yield* Deferred.await(initialized);
        const pending = yield* adapter
          .sendTurn({
            threadId: THREAD_ID,
            input: "Continue with this image",
            messageId: MessageId.make("early-image"),
            intentSequence: 24,
            attachments: [
              {
                type: "image",
                id: "thread-claude-1-12345678-1234-1234-1234-123456789abc",
                name: "fixture.png",
                mimeType: "image/png",
                sizeBytes: 4,
              },
            ],
          })
          .pipe(Effect.forkChild);
        yield* Deferred.await(reading);
        emitWorkflowFixtureSystemMessage(harness.query, "status", { status: "requesting" });
        const running = yield* Deferred.await(requesting);
        assert.isDefined(running.turnId);
        yield* Deferred.succeed(release, undefined);
        const accepted = yield* Fiber.join(pending);
        assert.equal(accepted.turnId, running.turnId);
        assert.equal((yield* adapter.listSessions())[0]?.activeTurnId, running.turnId);
        const prompt = yield* Effect.promise(() =>
          readFirstPromptMessage(harness.getLastCreateQueryInput()),
        );
        assert.equal(promptMessageText(prompt), "Continue with this image");
        assert.isDefined(prompt?.uuid);
        assert.notEqual(String(prompt?.uuid), running.turnId);
        assert.lengthOf(starts, 1);
        assert.deepEqual(harness.query.interruptCalls, []);
      }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)), Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps a user turn that starts while Claude's requesting status is being logged", () =>
    Effect.gen(function* () {
      const logging = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let hold = false;
      const harness = makeHarness({
        nativeEventLogger: {
          filePath: "memory://claude-background-request",
          write: () =>
            hold
              ? Deferred.succeed(logging, undefined).pipe(Effect.andThen(Deferred.await(release)))
              : Effect.void,
          close: () => Effect.void,
        },
      });
      yield* Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const initialized = yield* Deferred.make<void>();
        const cleared = yield* Deferred.make<void>();
        const starts: ProviderRuntimeEvent[] = [];
        const statuses: ProviderRuntimeEvent[] = [];
        yield* Stream.runForEach(adapter.streamEvents, (event) => {
          if (event.type === "session.configured") return Deferred.succeed(initialized, undefined);
          if (event.type === "turn.started") starts.push(event);
          if (
            event.type === "session.state.changed" &&
            event.payload.reason === "status:requesting"
          )
            statuses.push(event);
          if (event.type === "session.state.changed" && event.payload.reason === "status:active")
            return Deferred.succeed(cleared, undefined);
          return Effect.void;
        }).pipe(Effect.forkChild);
        yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "full-access" });
        emitWorkflowFixtureInit(harness.query, "2.1.357");
        yield* Deferred.await(initialized);
        hold = true;
        emitWorkflowFixtureSystemMessage(harness.query, "status", { status: "requesting" });
        yield* Deferred.await(logging);
        const user = yield* adapter.sendTurn({ threadId: THREAD_ID, input: "Continue" });
        hold = false;
        yield* Deferred.succeed(release, undefined);
        harness.query.emit({
          ...makeSuccessfulClaudeResult(WORKFLOW_FIXTURE_SESSION_ID),
          origin: { kind: "task-notification" },
          result: "Background output",
        });
        emitWorkflowFixtureSystemMessage(harness.query, "status", { status: null });
        yield* Deferred.await(cleared);
        assert.deepEqual(
          starts.map((e) => e.turnId),
          [user.turnId],
        );
        assert.deepEqual(
          statuses.map((e) => e.turnId),
          [user.turnId],
        );
        assert.equal((yield* adapter.listSessions())[0]?.activeTurnId, user.turnId);
      }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)), Effect.provide(harness.layer));
    }),
  );

  it.effect("binds a background request before publishing running so early input can steer", () => {
    const harness = makeHarness({ nativeVersion: "2.1.357", environment: {} });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const events: ProviderRuntimeEvent[] = [];
      const requesting = yield* Deferred.make<ProviderRuntimeEvent>();
      const firstReply = yield* Deferred.make<void>();
      const segmentEnd = yield* Deferred.make<void>();
      const finished = yield* Deferred.make<void>();
      const consumed = yield* Deferred.make<void>();
      const receipts = () =>
        events.filter(
          (event) =>
            event.type === "task.progress" &&
            String(event.payload.taskId).startsWith("claude-turn-steer-processing:"),
        );
      yield* Stream.runForEach(adapter.streamEvents, (event) => {
        events.push(event);
        if (event.type === "session.state.changed" && event.payload.reason === "status:requesting")
          return Deferred.succeed(requesting, event);
        if (event.type === "session.state.changed" && event.payload.reason === "status:active")
          return Deferred.succeed(segmentEnd, undefined);
        if (event.type === "content.delta") return Deferred.succeed(firstReply, undefined);
        if (event.type === "task.progress" && receipts().length > 0)
          return Deferred.succeed(consumed, undefined);
        if (
          event.type === "turn.completed" &&
          events.filter((e) => e.type === "turn.started").length === 2
        )
          return Deferred.succeed(finished, undefined);
        return Effect.void;
      }).pipe(Effect.forkChild);
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        runtimeMode: "full-access",
      });
      const original = yield* adapter.sendTurn({
        threadId: THREAD_ID,
        input: "Start a background job",
      });
      const query = harness.query;
      const native = WORKFLOW_FIXTURE_SESSION_ID;
      emitWorkflowFixtureInit(query, "2.1.357");
      emitWorkflowFixtureSystemMessage(query, "task_started", {
        task_id: "background-job",
        task_type: "local_bash",
        description: "Background job",
        is_backgrounded: true,
      });
      query.emit({ ...makeSuccessfulClaudeResult(native), user_message_uuid: original.turnId });
      emitWorkflowFixtureSystemMessage(query, "task_notification", {
        task_id: "background-job",
        status: "completed",
        summary: "Background job completed",
      });
      emitWorkflowFixtureSystemMessage(query, "background_tasks_changed", { tasks: [] });
      emitWorkflowFixtureInit(query, "2.1.357");
      const status = {
        type: "system",
        subtype: "status",
        status: "requesting",
        session_id: native,
        uuid: "71000000-0000-4000-8000-000000000350",
      } satisfies SDKMessage;
      query.emit(status);

      // The client submitted between this status and the first assistant block.
      // The event stream and live inventory must already name the same target.
      const running = yield* Deferred.await(requesting);
      const starts = () => events.filter((event) => event.type === "turn.started");
      assert.lengthOf(starts(), 2);
      const target = starts()[1]?.turnId;
      if (!target) throw new Error("Expected a steerable background turn before first output.");
      assert.notEqual(target, original.turnId);
      assert.equal(running.turnId, target);
      assert.equal(running.subagentRuntimeId, session.subagentRuntimeId);
      assert.equal((yield* adapter.listSessions())[0]?.activeTurnId, target);
      const messageId = MessageId.make("early-follow-up");
      yield* adapter.steerTurn({
        threadId: THREAD_ID,
        expectedTurnId: target,
        messageId,
        intentSequence: 23,
        input: "Continue",
      });
      const prompts = yield* Effect.promise(() =>
        readPromptMessages(harness.getLastCreateQueryInput(), 2),
      );
      const followUp = prompts[1]?.uuid;
      if (!followUp) throw new Error("Expected a UUID-stamped follow-up.");
      assert.equal(promptMessageText(prompts[1]), "Continue");
      query.emit({ ...status, uuid: "71000000-0000-4000-8000-000000000351" });
      query.emit(
        makeClaudeResponseLimitAssistant({ sessionId: native, text: "Background output" }),
      );
      yield* Deferred.await(firstReply);
      assert.lengthOf(starts(), 2);
      assert.lengthOf(receipts(), 0);
      assert.deepEqual(query.interruptCalls, []);
      query.emit({
        ...makeSuccessfulClaudeResult(native),
        origin: { kind: "task-notification" },
        uuid: "71000000-0000-4000-8000-000000000352",
        result: "Background work finished",
      });
      query.emit({ ...status, status: null });
      yield* Deferred.await(segmentEnd);
      assert.equal((yield* adapter.listSessions())[0]?.activeTurnId, target);
      assert.lengthOf(receipts(), 0);
      query.emit(
        makeClaudeResponseLimitAssistant({
          sessionId: native,
          text: "Follow-up output",
          uuid: "71000000-0000-4000-8000-000000000354",
          userMessageUuid: followUp,
        }),
      );
      yield* Deferred.await(consumed);
      assert.equal((yield* adapter.listSessions())[0]?.activeTurnId, target);
      query.emit({ ...makeSuccessfulClaudeResult(native), user_message_uuid: followUp });
      yield* Deferred.await(finished);
      assert.lengthOf(receipts(), 1);
      const receipt = receipts()[0];
      if (receipt?.type !== "task.progress") throw new Error("Missing Claude processing receipt.");
      assert.equal(receipt.turnId, target);
      assert.deepEqual(receipt.payload.usage, {
        provider: "claudeAgent",
        messageId,
        intentSequence: 23,
        providerInstanceId: "claudeAgent",
        subagentRuntimeId: session.subagentRuntimeId,
      });
      assert.deepEqual(
        (yield* adapter.readThread(THREAD_ID)).turns.map((turn) => turn.id),
        [original.turnId, target],
      );
      assert.equal((yield* adapter.listSessions())[0]?.status, "ready");
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect(
    "tracks successive synthetic-turn answer switches across assistant and stream_event frames",
    () => {
      const harness = makeHarness({ newQueryPerSession: true });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const nativeSessionId = "claude-synthetic-answer-switch";
        const foreignUuid = "ffffffff-ffff-4fff-8fff-ffffffffffff";
        for (const frameType of ["assistant", "stream_event"] as const) {
          const session = yield* adapter.startSession({
            threadId: THREAD_ID,
            provider: ProviderDriverKind.make("claudeAgent"),
            runtimeMode: "full-access",
          });
          const query = harness.queries.at(-1)!;
          query.emit({
            type: "assistant",
            session_id: nativeSessionId,
            uuid: "synthetic-first-reply",
            user_message_uuid: foreignUuid,
            user_message_uuids: [foreignUuid],
            parent_tool_use_id: null,
            message: { id: "synthetic-message", content: [] },
          } as unknown as SDKMessage);
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          const turnId = (yield* adapter.listSessions())[0]?.activeTurnId;
          if (!turnId) throw new Error("Expected a provider-initiated active turn.");
          for (const input of ["first folded user input", "second folded user input"]) {
            yield* adapter.steerTurn({
              threadId: session.threadId,
              expectedTurnId: turnId,
              input,
              attachments: [],
            });
          }
          const messages = yield* Effect.promise(() =>
            readPromptMessages(harness.getLastCreateQueryInput(), 2),
          );
          const [first, later] = messages.map((message) => message.uuid);
          if (!first || !later) throw new Error("Expected UUID-stamped folded inputs.");

          for (const [index, messageUuid] of [first, later].entries()) {
            query.emit({
              ...makeSuccessfulClaudeResult(nativeSessionId),
              uuid:
                index === 0
                  ? "00000000-0000-4000-8000-000000000301"
                  : "00000000-0000-4000-8000-000000000302",
              user_message_uuid: foreignUuid,
              user_message_uuids: [foreignUuid],
            });
            yield* Effect.yieldNow;
            yield* Effect.yieldNow;
            assert.equal((yield* adapter.listSessions())[0]?.activeTurnId, turnId);
            query.emit({
              type: frameType,
              session_id: nativeSessionId,
              uuid: `folded-reply-${index}`,
              parent_tool_use_id: null,
              user_message_uuid: messageUuid,
              user_message_uuids: [foreignUuid, first, ...(index > 0 ? [later] : [])],
              ...(frameType === "assistant"
                ? { message: { id: `folded-message-${index}`, content: [] } }
                : { event: { type: "message_start", message: { id: `folded-message-${index}` } } }),
            } as unknown as SDKMessage);
            query.emit({
              type: "command_lifecycle",
              command_uuid: messageUuid,
              state: "completed",
              session_id: nativeSessionId,
              uuid: `folded-completed-${index}`,
            } as unknown as SDKMessage);
            yield* Effect.yieldNow;
            yield* Effect.yieldNow;
            assert.equal((yield* adapter.listSessions())[0]?.activeTurnId, turnId);
            assert.equal((yield* adapter.readThread(session.threadId)).turns.length, 0);
          }

          query.emit({
            ...makeSuccessfulClaudeResult(nativeSessionId),
            uuid: "00000000-0000-4000-8000-000000000303",
            user_message_uuid: later,
            user_message_uuids: [foreignUuid, first, later],
          });
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          assert.equal((yield* adapter.listSessions())[0]?.status, "ready");
          const snapshot = yield* adapter.readThread(session.threadId);
          assert.equal(snapshot.turns.length, 1);
          assert.equal(snapshot.turns[0]?.id, turnId);
          assert.deepEqual(query.interruptCalls, []);
          assert.deepEqual(query.cancelAsyncMessageCalls, []);
          yield* adapter.stopSession(session.threadId);
        }
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect(
    "correlates result-only zero-inference successes without consuming another input",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
        });
        const turn = yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "/help",
          attachments: [],
        });
        yield* adapter.steerTurn({
          threadId: session.threadId,
          expectedTurnId: turn.turnId,
          input: "/status",
          attachments: [],
        });
        const messages = yield* Effect.promise(() =>
          readPromptMessages(harness.getLastCreateQueryInput(), 2),
        );
        const [first, later] = messages.map((message) => message.uuid);
        if (!first || !later) throw new Error("Expected UUID-stamped command inputs.");
        const nativeSessionId = "claude-zero-inference-results";
        const firstResult = {
          ...makeSuccessfulClaudeResult(nativeSessionId),
          uuid: "00000000-0000-4000-8000-000000000304",
          duration_api_ms: 0,
          num_turns: 0,
          user_message_uuid: first,
        } satisfies SDKMessage;
        // SDK 0.3.265 fixes the singular stamp even when no API request/reply
        // exists. Neither a missing plural stamp nor a replay licenses consuming
        // the next owned input. These fixtures never execute provider commands.
        harness.query.emit(firstResult);
        harness.query.emit(firstResult);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        assert.equal((yield* adapter.listSessions())[0]?.activeTurnId, turn.turnId);
        assert.equal((yield* adapter.readThread(session.threadId)).turns.length, 0);
        harness.query.emit({
          ...makeSuccessfulClaudeResult(nativeSessionId),
          uuid: "00000000-0000-4000-8000-000000000305",
          duration_api_ms: 0,
          num_turns: 0,
          user_message_uuid: later,
        });
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        assert.equal((yield* adapter.listSessions())[0]?.status, "ready");
        const snapshot = yield* adapter.readThread(session.threadId);
        assert.equal(snapshot.turns.length, 1);
        assert.equal(snapshot.turns[0]?.id, turn.turnId);
        assert.equal(snapshot.turns[0]?.items.length, 0);
        assert.deepEqual(harness.query.interruptCalls, []);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("keeps pending user input through Claude's batched empty background results", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "Continue the review",
        attachments: [],
      });
      yield* adapter.steerTurn({
        threadId: session.threadId,
        expectedTurnId: turn.turnId,
        input: "Include the latest changes",
        attachments: [],
      });
      const messages = yield* Effect.promise(() =>
        readPromptMessages(harness.getLastCreateQueryInput(), 2),
      );
      const [first, later] = messages.map((message) => message.uuid);
      if (!first || !later) throw new Error("Expected UUID-stamped user inputs.");
      const nativeSessionId = "claude-batched-background-completions";
      const emptyBackgroundResult = {
        ...makeSuccessfulClaudeResult(nativeSessionId),
        duration_api_ms: 0,
        num_turns: 0,
        result: "",
        origin: { kind: "task-notification" },
      } satisfies SDKMessage;

      // SDK 0.3.274 keeps one result per internally queued completion even
      // when only the final completion causes inference. Neither intermediary
      // has consumed a client UUID. Local sends can still be awaiting provider
      // admission, so the UUID ledger must survive regardless of queue counts.
      for (const uuid of [
        "00000000-0000-4000-8000-000000000306",
        "00000000-0000-4000-8000-000000000307",
      ] as const) {
        harness.query.emit({ ...emptyBackgroundResult, uuid });
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        assert.equal((yield* adapter.listSessions())[0]?.activeTurnId, turn.turnId);
        assert.equal((yield* adapter.readThread(session.threadId)).turns.length, 0);
      }

      // A provider-owned turn can subsequently incorporate an actual user
      // send. Its explicit correlation takes precedence over notification
      // origin, including zero-inference local-command results.
      harness.query.emit({
        ...emptyBackgroundResult,
        uuid: "00000000-0000-4000-8000-000000000308",
        user_message_uuid: first,
      });
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      assert.equal((yield* adapter.listSessions())[0]?.activeTurnId, turn.turnId);
      harness.query.emit({
        ...makeSuccessfulClaudeResult(nativeSessionId),
        uuid: "00000000-0000-4000-8000-000000000309",
        user_message_uuid: later,
      });
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      assert.equal((yield* adapter.listSessions())[0]?.status, "ready");
      const snapshot = yield* adapter.readThread(session.threadId);
      assert.equal(snapshot.turns.length, 1);
      assert.equal(snapshot.turns[0]?.id, turn.turnId);
      assert.deepEqual(harness.query.interruptCalls, []);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("rejects Claude steer input for a stale active turn id", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "first prompt",
        attachments: [],
      });

      const exit = yield* Effect.exit(
        adapter.steerTurn({
          threadId: session.threadId,
          expectedTurnId: "turn-stale" as never,
          input: "wrong turn",
          attachments: [],
        }),
      );
      assert.isTrue(exit._tag === "Failure");
      if (exit._tag === "Failure") {
        assert.include(String(exit.cause), "active turn mismatch");
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("does not close an active user turn when sendTurn is called directly", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      const activeTurn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "keep this turn running",
        attachments: [],
      });
      const secondSendExit = yield* Effect.exit(
        adapter.sendTurn({
          threadId: session.threadId,
          input: "this must use the queued follow-up path",
          attachments: [],
        }),
      );

      assert.equal(secondSendExit._tag, "Failure");
      if (secondSendExit._tag === "Failure") {
        assert.include(String(secondSendExit.cause), "turn/steer");
      }

      const activeSessions = yield* adapter.listSessions();
      assert.equal(activeSessions[0]?.status, "running");
      assert.equal(activeSessions[0]?.activeTurnId, activeTurn.turnId);
      assert.equal((yield* adapter.readThread(session.threadId)).turns.length, 0);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("maps Claude stream/runtime messages to canonical provider runtime events", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 10).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-sonnet-4-5",
        },
        runtimeMode: "full-access",
      });

      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-1",
        uuid: "stream-0",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "text",
            text: "",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-1",
        uuid: "stream-1",
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          index: 0,
          delta: {
            type: "text_delta",
            text: "Hi",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-1",
        uuid: "stream-2",
        parent_tool_use_id: null,
        event: {
          type: "content_block_stop",
          index: 0,
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-1",
        uuid: "stream-3",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 1,
          content_block: {
            type: "tool_use",
            id: "tool-1",
            name: "Bash",
            input: {
              command: "ls",
            },
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-1",
        uuid: "stream-4",
        parent_tool_use_id: null,
        event: {
          type: "content_block_stop",
          index: 1,
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "assistant",
        session_id: "sdk-session-1",
        uuid: "assistant-1",
        parent_tool_use_id: null,
        message: {
          id: "assistant-message-1",
          content: [{ type: "text", text: "Hi" }],
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-session-1",
        uuid: "result-1",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      assert.deepEqual(
        runtimeEvents.map((event) => event.type),
        [
          "session.started",
          "session.configured",
          "session.state.changed",
          "turn.started",
          "thread.started",
          "content.delta",
          "item.completed",
          "item.started",
          "item.completed",
          "turn.completed",
        ],
      );

      const turnStarted = runtimeEvents[3];
      assert.equal(turnStarted?.type, "turn.started");
      if (turnStarted?.type === "turn.started") {
        assert.equal(String(turnStarted.turnId), String(turn.turnId));
      }

      const deltaEvent = runtimeEvents.find((event) => event.type === "content.delta");
      assert.equal(deltaEvent?.type, "content.delta");
      if (deltaEvent?.type === "content.delta") {
        assert.equal(deltaEvent.payload.delta, "Hi");
        assert.equal(String(deltaEvent.turnId), String(turn.turnId));
      }

      const toolStarted = runtimeEvents.find((event) => event.type === "item.started");
      assert.equal(toolStarted?.type, "item.started");
      if (toolStarted?.type === "item.started") {
        assert.equal(toolStarted.payload.itemType, "command_execution");
      }

      const assistantCompletedIndex = runtimeEvents.findIndex(
        (event) =>
          event.type === "item.completed" && event.payload.itemType === "assistant_message",
      );
      const toolStartedIndex = runtimeEvents.findIndex((event) => event.type === "item.started");
      assert.equal(
        assistantCompletedIndex >= 0 &&
          toolStartedIndex >= 0 &&
          assistantCompletedIndex < toolStartedIndex,
        true,
      );

      const turnCompleted = runtimeEvents[runtimeEvents.length - 1];
      assert.equal(turnCompleted?.type, "turn.completed");
      if (turnCompleted?.type === "turn.completed") {
        assert.equal(String(turnCompleted.turnId), String(turn.turnId));
        assert.equal(turnCompleted.payload.state, "completed");
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "retires stale Claude sessions and suppresses synthetic assistant text on 401 auth failures",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;

        const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 10).pipe(
          Stream.runCollect,
          Effect.forkChild,
        );

        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
        });

        const turn = yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "hello",
          attachments: [],
        });

        harness.query.emit({
          type: "system",
          subtype: "api_retry",
          attempt: 1,
          max_retries: 10,
          retry_delay_ms: 510,
          error_status: 401,
          error: "authentication_failed",
          session_id: "stale-claude-session",
          uuid: "api-retry-auth-failure",
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "assistant",
          session_id: "stale-claude-session",
          uuid: "assistant-auth-failure",
          parent_tool_use_id: null,
          error: "authentication_failed",
          message: {
            id: "synthetic-auth-failure",
            model: "<synthetic>",
            role: "assistant",
            content: [
              {
                type: "text",
                text: "Failed to authenticate. API Error: 401 Invalid authentication credentials",
              },
            ],
          },
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "result",
          subtype: "success",
          is_error: true,
          api_error_status: 401,
          result: "Failed to authenticate. API Error: 401 Invalid authentication credentials",
          errors: [],
          session_id: "stale-claude-session",
          uuid: "result-auth-failure",
        } as unknown as SDKMessage);

        const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
        assert.equal(
          runtimeEvents.some((event) => event.type === "content.delta"),
          false,
        );

        const completed = runtimeEvents.find((event) => event.type === "turn.completed");
        assert.equal(completed?.type, "turn.completed");
        if (completed?.type === "turn.completed") {
          assert.equal(String(completed.turnId), String(turn.turnId));
          assert.equal(completed.payload.state, "failed");
          assert.include(
            String(completed.payload.errorMessage),
            "Invalid authentication credentials",
          );
          // The primary query's failure is the root's, and its typed SDK
          // error selects Cafe's "Sign-in required" copy without prose parsing.
          assert.equal(completed.diagnostic?.summary.subject.kind, "root");
          assert.equal(
            deriveProviderDiagnosticCategory(completed.diagnostic!.snapshot),
            "sign-in-required",
          );
          assert.notInclude(completed.diagnostic!.snapshot.json, String(THREAD_ID));
        }

        assert.equal(
          runtimeEvents.some((event) => event.type === "session.exited"),
          true,
        );
        assert.equal(harness.query.closeCalls, 1);
        assert.deepEqual(yield* adapter.listSessions(), []);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect(
    "gives a CLI-worded auth failure and its terminal echo one identical root diagnostic",
    () => {
      const authChanges: boolean[] = [];
      const harness = makeHarness({
        onAuthStatusChanged: (failed) =>
          Effect.sync(() => {
            authChanges.push(failed);
          }),
      });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const runtimeEventsFiber = yield* adapter.streamEvents.pipe(
          Stream.takeUntil((event) => event.type === "session.exited"),
          Stream.runCollect,
          Effect.forkChild,
        );
        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
        });
        yield* adapter.sendTurn({ threadId: session.threadId, input: "hello", attachments: [] });
        harness.query.emit({
          type: "assistant",
          session_id: "signed-out-session",
          uuid: "assistant-signed-out",
          parent_tool_use_id: null,
          error: "authentication_failed",
          message: {
            id: "synthetic-signed-out",
            model: "<synthetic>",
            role: "assistant",
            content: [{ type: "text", text: "Not logged in · Please run /login" }],
          },
        } as unknown as SDKMessage);
        // Claude Code's terminal result carries only CLI advice, no 401 status.
        harness.query.emit({
          type: "result",
          subtype: "success",
          is_error: true,
          api_error_status: null,
          result: "Not logged in · Please run /login",
          errors: [],
          session_id: "signed-out-session",
          uuid: "result-signed-out",
        } as unknown as SDKMessage);

        const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
        const completed = runtimeEvents.find((event) => event.type === "turn.completed");
        assert.equal(completed?.type, "turn.completed");
        const failure = completed?.diagnostic;
        assert.isDefined(failure);
        assert.equal(failure!.summary.subject.kind, "root");
        assert.equal(deriveProviderDiagnosticCategory(failure!.snapshot), "sign-in-required");
        assert.deepEqual(authChanges, [true]);
        assert.equal(harness.query.closeCalls, 1);
        assert.deepEqual(yield* adapter.listSessions(), []);
        assert.equal(
          runtimeEvents.some((event) => event.type === "content.delta"),
          false,
        );
        const runtimeError = runtimeEvents.find((event) => event.type === "runtime.error");
        if (runtimeError?.diagnostic) {
          // Same body, runtime generation and turn: ingestion folds the echo.
          assert.equal(
            providerDiagnosticOccurrenceKey(runtimeError.diagnostic),
            providerDiagnosticOccurrenceKey(failure!),
          );
        }
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("notifies the driver when a Claude turn fails with an auth error", () => {
    const authStatusChanged = Effect.runSync(Deferred.make<boolean>());
    const harness = makeHarness({
      onAuthStatusChanged: (failed) =>
        Deferred.succeed(authStatusChanged, failed).pipe(Effect.asVoid),
    });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: true,
        api_error_status: 401,
        result: "Failed to authenticate. API Error: 401 Invalid authentication credentials",
        errors: [],
        session_id: "stale-claude-session",
        uuid: "result-auth-failure",
      } as unknown as SDKMessage);
      assert.equal(yield* Deferred.await(authStatusChanged), true);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("keeps child auth errors from changing the instance login state", () => {
    const authChanges: boolean[] = [];
    const harness = makeHarness({
      onAuthStatusChanged: (failed) =>
        Effect.sync(() => {
          authChanges.push(failed);
        }),
    });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const events = yield* adapter.streamEvents.pipe(
        Stream.takeUntil((event) => event.type === "turn.completed"),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({ threadId: THREAD_ID, input: "hello", attachments: [] });
      harness.query.emit({
        type: "assistant",
        session_id: "root-session",
        uuid: "child-auth-error",
        parent_tool_use_id: "child-tool",
        error: "authentication_failed",
        message: {
          id: "child-message",
          model: "<synthetic>",
          role: "assistant",
          content: [{ type: "text", text: "Not logged in · Please run /login" }],
        },
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "Root completed successfully.",
        session_id: "root-session",
        uuid: "root-success",
      } as unknown as SDKMessage);
      yield* Fiber.join(events);
      assert.deepEqual(authChanges, [false]);
      assert.equal(harness.query.closeCalls, 0);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("clears recovered auth evidence before a later unrelated failure", () => {
    const authChanges: boolean[] = [];
    const harness = makeHarness({
      onAuthStatusChanged: (failed) =>
        Effect.sync(() => {
          authChanges.push(failed);
        }),
    });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      const recovered = yield* adapter.streamEvents.pipe(
        Stream.takeUntil((event) => event.type === "turn.completed"),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* adapter.sendTurn({ threadId: THREAD_ID, input: "hello", attachments: [] });
      harness.query.emit({
        type: "system",
        subtype: "api_retry",
        error: "authentication_failed",
        error_status: 401,
        session_id: "recovering-session",
        uuid: "auth-retry",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "Recovered.",
        session_id: "recovering-session",
        uuid: "recovered-result",
      } as unknown as SDKMessage);
      yield* Fiber.join(recovered);
      assert.deepEqual(authChanges, [true, false]);

      const failed = yield* adapter.streamEvents.pipe(
        Stream.takeUntil((event) => event.type === "turn.completed"),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* adapter.sendTurn({ threadId: THREAD_ID, input: "next", attachments: [] });
      harness.query.emit({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        num_turns: 1,
        errors: ["Unrelated execution failure."],
        session_id: "recovering-session",
        uuid: "unrelated-failure",
      } as unknown as SDKMessage);
      const events = Array.from(yield* Fiber.join(failed));
      const completed = events.find((event) => event.type === "turn.completed");
      assert.equal(completed?.type, "turn.completed");
      if (completed?.type === "turn.completed") assert.equal(completed.payload.state, "failed");
      assert.deepEqual(authChanges, [true, false]);
      assert.equal(harness.query.closeCalls, 0);
      assert.lengthOf(yield* adapter.listSessions(), 1);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("clears the driver auth-failure signal when a Claude turn completes", () => {
    const authStatusChanged = Effect.runSync(Deferred.make<boolean>());
    const harness = makeHarness({
      onAuthStatusChanged: (failed) =>
        Deferred.succeed(authStatusChanged, failed).pipe(Effect.asVoid),
    });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        duration_ms: 5,
        duration_api_ms: 5,
        num_turns: 1,
        result: "All good.",
        session_id: "fresh-claude-session",
        uuid: "result-auth-recovered",
      } as unknown as SDKMessage);
      assert.equal(yield* Deferred.await(authStatusChanged), false);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("maps Claude reasoning deltas, streamed tool inputs, and tool results", () => {
    const resourceUri = "mcp://private-provider/result.txt?token=do-not-persist";
    const nativeEvents: Array<{ event?: { payload?: unknown } }> = [];
    const harness = makeHarness({
      nativeEventLogger: {
        filePath: "memory://claude-resource-link-native-events",
        write: (event) => {
          nativeEvents.push(event as (typeof nativeEvents)[number]);
          return Effect.void;
        },
        close: () => Effect.void,
      },
    });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* adapter.streamEvents.pipe(
        Stream.takeUntil((event) => event.type === "turn.completed"),
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      harness.query.emit({
        type: "system",
        subtype: "init",
        session_id: "sdk-session-tool-streams",
        uuid: "summary-init",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-tool-streams",
        uuid: "summary-start",
        parent_tool_use_id: null,
        event: { type: "message_start", message: { id: "api-public-summary" } },
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-tool-streams",
        uuid: "stream-thinking",
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          index: 0,
          delta: {
            type: "thinking_delta",
            thinking: "Let",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-tool-streams",
        uuid: "stream-tool-start",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 1,
          content_block: {
            type: "tool_use",
            id: "tool-grep-1",
            name: "Grep",
            input: {},
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-tool-streams",
        uuid: "stream-tool-input-1",
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          index: 1,
          delta: {
            type: "input_json_delta",
            partial_json: '{"pattern":"foo","path":"src"}',
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-tool-streams",
        uuid: "stream-tool-stop",
        parent_tool_use_id: null,
        event: {
          type: "content_block_stop",
          index: 1,
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "user",
        session_id: "sdk-session-tool-streams",
        uuid: "user-tool-result",
        parent_tool_use_id: null,
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tool-grep-1",
              // Claude Code 2.1.258 / Agent SDK 0.3.258 render an MCP
              // resource_link into this text block while retaining the
              // structured resourceLinks metadata beside the user message.
              content: [
                {
                  type: "text",
                  text: `src/example.ts:1:foo\n[Resource link: result.txt] ${resourceUri}`,
                },
              ],
            },
          ],
        },
        tool_use_result: {
          timedOut: true,
          stoppedByMessage: true,
          resourceLinks: [
            {
              uri: resourceUri,
              name: "result.txt",
              title: "Search result",
              description: `A bounded provider resource at ${resourceUri}`,
              mimeType: "text/plain",
              size: 42,
              annotations: { secret: "provider-resource-annotation" },
            },
          ],
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-session-tool-streams",
        uuid: "result-tool-streams",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      assert.deepEqual(
        runtimeEvents.map((event) => event.type),
        [
          "session.started",
          "session.configured",
          "session.state.changed",
          "turn.started",
          "thread.started",
          "session.configured",
          "item.updated",
          "item.started",
          "item.updated",
          "item.updated",
          "item.completed",
          "item.completed",
          "turn.completed",
        ],
      );

      const reasoningDelta = runtimeEvents.find(
        (event) => event.type === "item.updated" && event.payload.itemType === "reasoning",
      );
      assert.equal(reasoningDelta?.type, "item.updated");
      if (reasoningDelta?.type === "item.updated") {
        assert.equal(reasoningDelta.payload.detail, "Let");
        assert.equal(String(reasoningDelta.turnId), String(turn.turnId));
      }

      const toolStarted = runtimeEvents.find((event) => event.type === "item.started");
      assert.equal(toolStarted?.type, "item.started");
      if (toolStarted?.type === "item.started") {
        assert.equal(toolStarted.payload.itemType, "dynamic_tool_call");
      }

      const toolInputUpdated = runtimeEvents.find(
        (event) =>
          event.type === "item.updated" &&
          (event.payload.data as { input?: { pattern?: string; path?: string } } | undefined)?.input
            ?.pattern === "foo",
      );
      assert.equal(toolInputUpdated?.type, "item.updated");
      if (toolInputUpdated?.type === "item.updated") {
        assert.deepEqual(toolInputUpdated.payload.data, {
          toolName: "Grep",
          input: {
            pattern: "foo",
            path: "src",
          },
        });
      }

      const toolResultUpdated = runtimeEvents.find(
        (event) =>
          event.type === "item.updated" &&
          (event.payload.data as { result?: { tool_use_id?: string } } | undefined)?.result
            ?.tool_use_id === "tool-grep-1",
      );
      assert.equal(toolResultUpdated?.type, "item.updated");
      if (toolResultUpdated?.type === "item.updated") {
        assert.equal(
          toolResultUpdated.payload.title,
          "Partial search results · interrupted by a new message",
        );
        const completedSearch = runtimeEvents.find(
          (event) => event.type === "item.completed" && event.itemId === "tool-grep-1",
        );
        assert.equal(completedSearch?.type, "item.completed");
        if (completedSearch?.type === "item.completed") {
          assert.equal(completedSearch.payload.status, "completed");
          assert.equal(completedSearch.payload.title, toolResultUpdated.payload.title);
        }
        const data = toolResultUpdated.payload.data as {
          result?: { content?: Array<{ type?: string; text?: string }> };
          resourceLinks?: Array<Record<string, unknown>>;
        };
        const redactedToolText = data.result?.content?.[0]?.text ?? "";
        assert.include(redactedToolText, "src/example.ts:1:foo");
        assert.include(redactedToolText, "[Resource link: result.txt]");
        assert.match(redactedToolText, /\[resource URI omitted; ref sha256:[a-f0-9]{64}\]/);
        assert.deepInclude(data.resourceLinks?.[0] ?? {}, {
          name: "result.txt",
          title: "Search result",
          mimeType: "text/plain",
          size: 42,
          scheme: "mcp",
        });
        assert.match(String(data.resourceLinks?.[0]?.referenceId), /^sha256:[a-f0-9]{64}$/);
        assert.include(redactedToolText, String(data.resourceLinks?.[0]?.referenceId));
        assert.include(
          String(data.resourceLinks?.[0]?.description),
          "A bounded provider resource at [resource URI omitted; ref sha256:",
        );
        const serializedRaw = encodeProviderJsonString(toolResultUpdated.raw?.payload);
        assert.notInclude(serializedRaw, resourceUri);
        assert.notInclude(serializedRaw, "do-not-persist");
        assert.notInclude(serializedRaw, "provider-resource-annotation");
        assert.notInclude(serializedRaw, "src/example.ts:1:foo");
      }

      const serializedRuntimeEvents = encodeProviderJsonString(runtimeEvents);
      assert.notInclude(serializedRuntimeEvents, resourceUri);
      assert.notInclude(serializedRuntimeEvents, "do-not-persist");
      assert.notInclude(serializedRuntimeEvents, "provider-resource-annotation");
      assert.include(serializedRuntimeEvents, "src/example.ts:1:foo");

      const serializedThread = encodeProviderJsonString(
        yield* adapter.readThread(session.threadId),
      );
      assert.notInclude(serializedThread, resourceUri);
      assert.notInclude(serializedThread, "do-not-persist");
      assert.include(serializedThread, "src/example.ts:1:foo");

      const serializedNativeEvents = encodeProviderJsonString(nativeEvents);
      assert.notInclude(serializedNativeEvents, resourceUri);
      assert.notInclude(serializedNativeEvents, "do-not-persist");
      assert.notInclude(serializedNativeEvents, "provider-resource-annotation");
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "quarantines tool results when resource-link metadata exceeds inspection bounds",
    () => {
      const overflowResourceUri =
        "mcp://private-provider/overflow-report?bearer=entry-101-must-not-persist";
      const nativeEvents: Array<{ event?: { payload?: unknown } }> = [];
      const harness = makeHarness({
        nativeEventLogger: {
          filePath: "memory://claude-resource-link-overflow-native-events",
          write: (event) => {
            nativeEvents.push(event as (typeof nativeEvents)[number]);
            return Effect.void;
          },
          close: () => Effect.void,
        },
      });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 9).pipe(
          Stream.runCollect,
          Effect.forkChild,
        );

        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
        });
        yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "exercise resource overflow quarantine",
          attachments: [],
        });

        harness.query.emit({
          type: "stream_event",
          session_id: "sdk-session-resource-overflow",
          uuid: "stream-resource-overflow-tool",
          parent_tool_use_id: null,
          event: {
            type: "content_block_start",
            index: 0,
            content_block: {
              type: "tool_use",
              id: "tool-resource-overflow",
              name: "Grep",
              input: {},
            },
          },
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "user",
          session_id: "sdk-session-resource-overflow",
          uuid: "user-resource-overflow-result",
          parent_tool_use_id: null,
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "tool-resource-overflow",
                // Deliberately avoid Claude's standard `[Resource link: …] URI`
                // rendering. The URI is known only to structured entry 101, so
                // bounded exact redaction cannot see it and must fail closed.
                content: [
                  {
                    type: "text",
                    text: `Useful-but-untrusted provider output: ${overflowResourceUri}`,
                  },
                ],
              },
            ],
          },
          tool_use_result: {
            resourceLinks: [
              ...Array.from({ length: 100 }, (_, index) => ({
                uri: `mcp://bounded-provider/resource-${index}`,
                name: `resource-${index}`,
              })),
              {
                uri: overflowResourceUri,
                name: "overflow-report",
                annotations: { secret: "overflow-annotation-must-not-persist" },
              },
            ],
          },
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "result",
          subtype: "success",
          is_error: false,
          errors: [],
          session_id: "sdk-session-resource-overflow",
          uuid: "result-resource-overflow",
        } as unknown as SDKMessage);

        const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
        const toolResultUpdated = runtimeEvents.find(
          (event) =>
            event.type === "item.updated" &&
            (event.payload.data as { result?: unknown } | undefined)?.result !== undefined,
        );
        assert.equal(toolResultUpdated?.type, "item.updated");
        if (toolResultUpdated?.type === "item.updated") {
          assert.deepEqual((toolResultUpdated.payload.data as { result?: unknown }).result, {
            type: "tool_result",
            content: "[tool result omitted: resource-link metadata exceeded safety limit]",
          });
        }

        const serializedRuntimeEvents = encodeProviderJsonString(runtimeEvents);
        assert.notInclude(serializedRuntimeEvents, overflowResourceUri);
        assert.notInclude(serializedRuntimeEvents, "entry-101-must-not-persist");
        assert.notInclude(serializedRuntimeEvents, "overflow-annotation-must-not-persist");
        assert.notInclude(serializedRuntimeEvents, "Useful-but-untrusted provider output");

        const serializedThread = encodeProviderJsonString(
          yield* adapter.readThread(session.threadId),
        );
        assert.notInclude(serializedThread, overflowResourceUri);
        assert.notInclude(serializedThread, "entry-101-must-not-persist");
        assert.notInclude(serializedThread, "Useful-but-untrusted provider output");
        assert.include(serializedThread, "resource-link metadata exceeded safety limit");

        const serializedNativeEvents = encodeProviderJsonString(nativeEvents);
        assert.notInclude(serializedNativeEvents, overflowResourceUri);
        assert.notInclude(serializedNativeEvents, "entry-101-must-not-persist");
        assert.notInclude(serializedNativeEvents, "overflow-annotation-must-not-persist");
        assert.notInclude(serializedNativeEvents, "Useful-but-untrusted provider output");
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("falls back to a default plan step label for blank TodoWrite content", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 10).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-todo-plan",
        uuid: "stream-todo-start",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 1,
          content_block: {
            type: "tool_use",
            id: "tool-todo-1",
            name: "TodoWrite",
            input: {},
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-todo-plan",
        uuid: "stream-todo-input",
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          index: 1,
          delta: {
            type: "input_json_delta",
            partial_json:
              '{"todos":[{"content":"   ","status":"in_progress"},{"content":"Ship it","status":"completed"}]}',
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-todo-plan",
        uuid: "stream-todo-stop",
        parent_tool_use_id: null,
        event: {
          type: "content_block_stop",
          index: 1,
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-session-todo-plan",
        uuid: "result-todo-plan",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      const planUpdated = runtimeEvents.find((event) => event.type === "turn.plan.updated");
      assert.equal(planUpdated?.type, "turn.plan.updated");
      if (planUpdated?.type === "turn.plan.updated") {
        assert.equal(String(planUpdated.turnId), String(turn.turnId));
        assert.deepEqual(planUpdated.payload.plan, [
          { step: "Task", status: "inProgress" },
          { step: "Ship it", status: "completed" },
        ]);
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("classifies Claude Task tool invocations as collaboration agent work", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 8).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "delegate this",
        attachments: [],
      });

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-task",
        uuid: "stream-task-1",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "tool_use",
            id: "tool-task-1",
            name: "Task",
            input: {
              description: "Review the database layer",
              prompt: "Audit the SQL changes",
              subagent_type: "code-reviewer",
            },
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "assistant",
        session_id: "sdk-session-task",
        uuid: "assistant-task-1",
        parent_tool_use_id: null,
        message: {
          id: "assistant-message-task-1",
          content: [{ type: "text", text: "Delegated" }],
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-session-task",
        uuid: "result-task-1",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      const toolStarted = runtimeEvents.find((event) => event.type === "item.started");
      assert.equal(toolStarted?.type, "item.started");
      if (toolStarted?.type === "item.started") {
        assert.equal(toolStarted.payload.itemType, "collab_agent_tool_call");
        assert.equal(toolStarted.payload.title, "Subagent task");
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  for (const { stopReason, stop } of [
    { stopReason: null, stop: "accepted" as const },
    { stopReason: "tool_use" as const, stop: "accepted" as const },
    { stopReason: null, stop: "missing" as const },
    { stopReason: null, stop: "rejected" as const },
    { stopReason: null, stop: "stale-turn" as const },
    { stopReason: null, stop: "foreign-session" as const },
    { stopReason: null, stop: "foreign-input" as const },
    { stopReason: null, stop: "late-acceptance" as const },
  ]) {
    it.effect(`handles diagnostic-only ${stopReason} results after ${stop} Stop`, () => {
      return Effect.gen(function* () {
        const loggerEntered = yield* Deferred.make<void>();
        const releaseLogger = yield* Deferred.make<void>();
        let holdResult = false;
        yield* Effect.addFinalizer(() => Deferred.succeed(releaseLogger, undefined));
        const harness = makeHarness({
          nativeEventLogger: {
            filePath: "memory://claude-stop-result-fixture",
            write: () =>
              holdResult
                ? Deferred.succeed(loggerEntered, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseLogger)),
                  )
                : Effect.void,
            close: () => Effect.void,
          },
        });
        yield* Effect.gen(function* () {
          const adapter = yield* ClaudeAdapter;
          const started = yield* Deferred.make<void>();
          const eventsFiber = yield* adapter.streamEvents.pipe(
            Stream.tap((event) =>
              event.type === "thread.started" ? Deferred.succeed(started, undefined) : Effect.void,
            ),
            Stream.takeUntil((event) => event.type === "turn.completed"),
            Stream.runCollect,
            Effect.forkChild,
          );
          const session = yield* adapter.startSession({
            threadId: THREAD_ID,
            provider: ProviderDriverKind.make("claudeAgent"),
            runtimeMode: "full-access",
          });
          const turn = yield* adapter.sendTurn({
            threadId: session.threadId,
            input: "hello",
            attachments: [],
          });
          const [prompt] = yield* Effect.promise(() =>
            readPromptMessages(harness.getLastCreateQueryInput(), 1),
          );
          if (!prompt?.uuid) throw new Error("Expected the submitted prompt UUID.");
          const nativeSessionId = "00000000-0000-4000-8000-000000000001";
          emitWorkflowFixtureInit(harness.query, "2.1.295", nativeSessionId);
          yield* Deferred.await(started);
          harness.query.interruptResponse = { still_queued: [prompt.uuid] };
          if (stop === "rejected") harness.query.interruptFailure = new Error("Stop rejected");
          const emitResult = () =>
            harness.query.emit({
              ...makeStoppedClaudeResult(
                stop === "foreign-session"
                  ? "00000000-0000-4000-8000-000000000099"
                  : nativeSessionId,
                stopReason,
              ),
              ...(stop === "foreign-input"
                ? { user_message_uuid: "00000000-0000-4000-8000-000000000099" }
                : {}),
            });
          if (stop === "late-acceptance") {
            harness.query.beforeInterruptResponse = async () => {
              holdResult = true;
              emitResult();
              await Effect.runPromise(Deferred.await(loggerEntered));
            };
          }
          if (stop !== "missing") {
            const interrupted = yield* adapter
              .interruptTurn(
                session.threadId,
                stop === "stale-turn" ? TurnId.make("foreign-turn") : turn.turnId,
              )
              .pipe(Effect.result);
            assert.equal(interrupted._tag, stop === "rejected" ? "Failure" : "Success");
          }
          if (stop === "late-acceptance") yield* Deferred.succeed(releaseLogger, undefined);
          else emitResult();
          const events = Array.from(yield* Fiber.join(eventsFiber));
          const terminal = events.find((event) => event.type === "turn.completed");
          assert.equal(terminal?.type, "turn.completed");
          if (terminal?.type !== "turn.completed") return;
          assert.equal(terminal.turnId, turn.turnId);
          assert.equal(terminal.payload.state, stop === "accepted" ? "interrupted" : "failed");
          if (stop === "accepted") {
            assert.equal(terminal.payload.errorMessage, undefined);
            assert.equal(terminal.diagnostic, undefined);
            assert.equal(
              events.some((event) => event.type === "runtime.error"),
              false,
            );
            assert.equal(harness.query.closeCalls, 0);
            assert.equal(harness.createInputs.length, 1);
            const next = yield* adapter.sendTurn({
              threadId: session.threadId,
              input: "continue",
              attachments: [],
            });
            assert.notEqual(next.turnId, turn.turnId);
            assert.equal(harness.createInputs.length, 1);
            const nextCompleted = yield* adapter.streamEvents.pipe(
              Stream.filter((event) => event.type === "turn.completed"),
              Stream.runHead,
              Effect.forkChild,
            );
            harness.query.emit(makeStoppedClaudeResult(nativeSessionId, stopReason));
            const nextTerminal = yield* Fiber.join(nextCompleted);
            assert.equal(nextTerminal._tag, "Some");
            if (nextTerminal._tag === "Some" && nextTerminal.value.type === "turn.completed") {
              assert.equal(nextTerminal.value.turnId, next.turnId);
              assert.equal(nextTerminal.value.payload.state, "failed");
            }
          } else {
            assert.equal(
              events.some((event) => event.type === "runtime.error"),
              true,
            );
          }
        }).pipe(
          Effect.ensuring(Deferred.succeed(releaseLogger, undefined)),
          Effect.provide(harness.layer),
        );
      }).pipe(Effect.provideService(Random.Random, makeDeterministicRandomService()));
    });
  }

  it.effect("treats user-aborted Claude results as interrupted without a runtime error", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 6).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      harness.query.emit({
        type: "result",
        subtype: "error_during_execution",
        is_error: false,
        errors: ["Error: Request was aborted."],
        stop_reason: "tool_use",
        session_id: "sdk-session-abort",
        uuid: "result-abort",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      assert.deepEqual(
        runtimeEvents.map((event) => event.type),
        [
          "session.started",
          "session.configured",
          "session.state.changed",
          "turn.started",
          "thread.started",
          "turn.completed",
        ],
      );

      const turnCompleted = runtimeEvents[runtimeEvents.length - 1];
      assert.equal(turnCompleted?.type, "turn.completed");
      if (turnCompleted?.type === "turn.completed") {
        assert.equal(String(turnCompleted.turnId), String(turn.turnId));
        assert.equal(turnCompleted.payload.state, "interrupted");
        assert.equal(turnCompleted.payload.errorMessage, "Error: Request was aborted.");
        assert.equal(turnCompleted.payload.stopReason, "tool_use");
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("closes the session when the Claude stream aborts after a turn starts", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 6).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      const turn = yield* adapter.sendTurn({
        threadId: THREAD_ID,
        input: "hello",
        attachments: [],
      });

      harness.query.fail(new Error("All fibers interrupted without error"));

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      assert.deepEqual(
        runtimeEvents.map((event) => event.type),
        [
          "session.started",
          "session.configured",
          "session.state.changed",
          "turn.started",
          "turn.completed",
          "session.exited",
        ],
      );

      const turnCompleted = runtimeEvents[4];
      assert.equal(turnCompleted?.type, "turn.completed");
      if (turnCompleted?.type === "turn.completed") {
        assert.equal(String(turnCompleted.turnId), String(turn.turnId));
        assert.equal(turnCompleted.payload.state, "interrupted");
        assert.equal(turnCompleted.payload.errorMessage, "Claude runtime interrupted.");
      }

      const sessionExited = runtimeEvents[5];
      assert.equal(sessionExited?.type, "session.exited");

      assert.equal(yield* adapter.hasSession(THREAD_ID), false);
      const sessions = yield* adapter.listSessions();
      assert.equal(sessions.length, 0);
      assert.equal(harness.query.closeCalls, 1);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("closes the previous session before replacing an existing thread session", () => {
    const queries: FakeClaudeQuery[] = [];
    const layer = Layer.effect(
      ClaudeAdapter,
      Effect.gen(function* () {
        const claudeConfig = decodeClaudeSettings({});
        return yield* makeClaudeAdapter(claudeConfig, {
          createQuery: () => {
            const query = new FakeClaudeQuery();
            queries.push(query);
            return query;
          },
        });
      }),
    ).pipe(
      Layer.provideMerge(
        ServerConfig.layerTest("/tmp/claude-adapter-test", {
          prefix: "cafe-claude-adapter-replacement-",
        }),
      ),
      Layer.provideMerge(ServerSettingsService.layerTest()),
      Layer.provideMerge(NodeServices.layer),
    );

    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 6).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const firstSession = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      const secondSession = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
        resumeCursor: firstSession.resumeCursor,
      });

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      const activeSessions = yield* adapter.listSessions();

      assert.equal(queries.length, 2);
      assert.equal(queries[0]?.closeCalls, 1);
      assert.equal(queries[1]?.closeCalls, 0);
      assert.equal(yield* adapter.hasSession(THREAD_ID), true);
      assert.equal(activeSessions.length, 1);
      assert.deepEqual(activeSessions[0]?.resumeCursor, secondSession.resumeCursor);
      assert.deepEqual(
        runtimeEvents.map((event) => event.type),
        [
          "session.started",
          "session.configured",
          "session.state.changed",
          "session.started",
          "session.configured",
          "session.state.changed",
        ],
      );
      assert.equal(
        runtimeEvents.some((event) => event.type === "session.exited"),
        false,
      );
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(layer),
    );
  });

  it.effect(
    "stops a quiet Claude SDK generator without waiting for another provider message",
    () => {
      const harness = makeHarness({ environment: {} });
      const reader = holdClaudeSdkReader(harness.query);
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        let stopping: Fiber.Fiber<void, ProviderAdapterError> | undefined;
        yield* Effect.gen(function* () {
          yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "full-access" });
          yield* Effect.promise(() => reader.nextEntered);
          stopping = yield* adapter.stopSession(THREAD_ID).pipe(Effect.forkChild);
          // This receipt comes from the real generator's return wrapper. The
          // pre-fix order reaches it with zero close calls and would otherwise
          // remain blocked behind next(), before the old close budget starts.
          assert.equal(yield* Effect.promise(() => reader.returnEntered), 1);
          yield* Fiber.join(stopping);
          assert.equal(harness.query.closeCalls, 1);
          assert.equal(reader.returnCalls, 1);
          assert.equal(harness.createInputs.length, 1);
          assert.deepEqual(yield* adapter.listSessions(), []);
        }).pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              // Also release and join on the intended pre-fix assertion failure;
              // a failed regression must not leave its synthetic reader behind.
              reader.release();
              if (stopping) yield* Fiber.await(stopping);
              if ((yield* adapter.listSessions()).length > 0)
                yield* adapter.stopSession(THREAD_ID).pipe(Effect.orDie);
            }),
          ),
        );
      }).pipe(Effect.provide(harness.layer));
    },
  );

  for (const failure of ["close-refused", "reader-held"] as const) {
    it.effect(`retains the exact Claude reader owner when retirement is ${failure}`, () => {
      const harness = makeHarness({ environment: {}, newQueryPerSession: true });
      const reader = holdClaudeSdkReader(harness.query, failure === "reader-held");
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const events: ProviderRuntimeEvent[] = [];
        const nextReady = yield* Deferred.make<void>();
        let readyCount = 0;
        let stopping: Fiber.Fiber<void, ProviderAdapterError> | undefined;
        yield* Stream.runForEach(adapter.streamEvents, (event) =>
          Effect.gen(function* () {
            events.push(event);
            if (event.type === "session.state.changed" && event.payload.state === "ready") {
              readyCount += 1;
              if (readyCount === 2) yield* Deferred.succeed(nextReady, undefined);
            }
          }),
        ).pipe(Effect.forkChild);
        yield* Effect.gen(function* () {
          yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "full-access" });
          yield* Effect.promise(() => reader.nextEntered);
          if (failure === "close-refused") {
            harness.query.closeFailure = new Error("private synthetic close refusal");
          }
          stopping = yield* adapter.stopSession(THREAD_ID).pipe(Effect.forkChild);
          if (failure === "reader-held") {
            assert.equal(yield* Effect.promise(() => reader.returnEntered), 1);
            yield* TestClock.adjust(10_000);
          }
          yield* Fiber.join(stopping);
          assert.equal((yield* adapter.listSessions())[0]?.status, "error");
          assert.equal(yield* adapter.hasSession(THREAD_ID), false);
          assert.equal(reader.returnCalls, failure === "close-refused" ? 0 : 1);
          const replacing = yield* adapter
            .startSession({ threadId: THREAD_ID, runtimeMode: "full-access" })
            .pipe(Effect.result, Effect.forkChild);
          // The start retries the close within the same ten-second budget.
          if (failure === "reader-held") yield* TestClock.adjust(10_000);
          const replacement = yield* Fiber.join(replacing);
          assert.equal(replacement._tag, "Failure");
          if (replacement._tag === "Failure") {
            assert.equal(
              "remoteErrorTag" in replacement.failure ? replacement.failure.remoteErrorTag : null,
              "subagent-concurrency-retirement-uncertain",
            );
          }
          assert.equal(harness.createInputs.length, 1);
          assert.equal(harness.query.closeCalls, 2);
          if (failure === "reader-held") {
            // A timeout must retain the same reader handle. Another explicit
            // Stop still cannot claim retirement while that return is held.
            stopping = yield* adapter.stopSession(THREAD_ID).pipe(Effect.forkChild);
            yield* TestClock.adjust(10_000);
            yield* Fiber.join(stopping);
            assert.equal((yield* adapter.listSessions())[0]?.status, "error");
            assert.equal(harness.query.closeCalls, 3);
          }
          harness.query.closeFailure = undefined;
          reader.release();
          yield* adapter.stopSession(THREAD_ID);
          assert.deepEqual(yield* adapter.listSessions(), []);
          yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "full-access" });
          // The next ready event is an ordered stream barrier: every preceding
          // exit has now been projected, so an uncertain Stop cannot hide an
          // earlier false session.exited behind subscriber scheduling.
          yield* Deferred.await(nextReady);
          assert.equal(events.filter((event) => event.type === "session.exited").length, 1);
          assert.equal(harness.createInputs.length, 2);
          assert.equal(reader.returnCalls, 1);
        }).pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              harness.query.closeFailure = undefined;
              reader.release();
              if (stopping) yield* Fiber.await(stopping);
              if ((yield* adapter.listSessions()).length > 0)
                yield* adapter.stopSession(THREAD_ID).pipe(Effect.orDie);
            }),
          ),
        );
      }).pipe(Effect.provide(harness.layer));
    });
  }

  it.effect("fences a cancelled Claude replacement until its already-closed reader retires", () => {
    const harness = makeHarness({
      subagentConcurrencySupported: true,
      newQueryPerSession: true,
      environment: {},
    });
    const reader = holdClaudeSdkReader(harness.query, true);
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      let replacing: Fiber.Fiber<ProviderSession, ProviderAdapterError> | undefined;
      yield* Effect.gen(function* () {
        yield* adapter.startSession({
          threadId: THREAD_ID,
          runtimeMode: "full-access",
          maxConcurrentSubagents: 8,
        });
        yield* Effect.promise(() => reader.nextEntered);
        replacing = yield* adapter
          .startSession({
            threadId: THREAD_ID,
            runtimeMode: "full-access",
            maxConcurrentSubagents: 4,
            requireIdleForSubagentLimitChange: true,
          })
          .pipe(Effect.forkChild);
        // This public idle-limit path closes the query synchronously before
        // handing stopSessionInternal its already-closed ownership receipt.
        // Its reader's real return is now admitted but deliberately unjoined.
        assert.equal(yield* Effect.promise(() => reader.returnEntered), 1);
        yield* Fiber.interrupt(replacing);
        assert.equal(yield* adapter.hasSession(THREAD_ID), false);
        const starting = yield* adapter
          .startSession({
            threadId: THREAD_ID,
            runtimeMode: "full-access",
            maxConcurrentSubagents: 4,
          })
          .pipe(Effect.result, Effect.forkChild);
        // Its close retry waits for the same held reader, then refuses. Let that
        // retry reach the native close before its deadline can elapse.
        yield* Effect.promise(() => vi.waitFor(() => assert.equal(harness.query.closeCalls, 2)));
        yield* TestClock.adjust(10_000);
        const competing = yield* Fiber.join(starting);
        assert.equal(competing._tag, "Failure");
        if (competing._tag === "Failure") {
          assert.equal(
            "remoteErrorTag" in competing.failure ? competing.failure.remoteErrorTag : null,
            "subagent-concurrency-retirement-uncertain",
          );
        }
        assert.equal(harness.createInputs.length, 1);
        assert.equal(harness.query.closeCalls, 2);
        reader.release();
        yield* adapter.stopSession(THREAD_ID);
        assert.deepEqual(yield* adapter.listSessions(), []);
      }).pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            reader.release();
            if (replacing) yield* Fiber.await(replacing);
            if ((yield* adapter.listSessions()).length > 0)
              yield* adapter.stopSession(THREAD_ID).pipe(Effect.orDie);
          }),
        ),
      );
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect(
    "deduplicates concurrent stopSession calls so cleanup and session.exited run once",
    () => {
      const harness = makeHarness({ environment: {} });
      const reader = holdClaudeSdkReader(harness.query, true);
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const events: ProviderRuntimeEvent[] = [];
        const collector = yield* Stream.runForEach(adapter.streamEvents, (event) =>
          Effect.sync(() => {
            events.push(event);
          }),
        ).pipe(Effect.forkChild);
        let firstStop: Fiber.Fiber<void, ProviderAdapterError> | undefined;
        let secondStop: Fiber.Fiber<void, ProviderAdapterError> | undefined;
        yield* Effect.gen(function* () {
          yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "full-access" });
          yield* Effect.promise(() => reader.nextEntered);
          firstStop = yield* adapter.stopSession(THREAD_ID).pipe(Effect.forkChild);
          assert.equal(yield* Effect.promise(() => reader.returnEntered), 1);
          secondStop = yield* adapter.stopSession(THREAD_ID).pipe(Effect.forkChild);
          yield* Effect.yieldNow;
          reader.release();
          yield* Fiber.join(firstStop);
          yield* Fiber.join(secondStop);
          yield* Effect.yieldNow;
          assert.equal(harness.query.closeCalls, 1);
          assert.equal(events.filter((event) => event.type === "session.exited").length, 1);
          assert.deepEqual(yield* adapter.listSessions(), []);
        }).pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              reader.release();
              if (firstStop) yield* Fiber.await(firstStop);
              if (secondStop) yield* Fiber.await(secondStop);
              yield* Fiber.interrupt(collector);
              if ((yield* adapter.listSessions()).length > 0)
                yield* adapter.stopSession(THREAD_ID).pipe(Effect.orDie);
            }),
          ),
        );
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect("stopSession does not throw into the SDK prompt consumer", () => {
    // The SDK consumes user messages via `for await (... of prompt)`.
    // Stopping a session must end that loop cleanly — not throw an error.
    //
    // FakeClaudeQuery.close() masks this by resolving pending iterators
    // before the shutdown propagates. Override it to match real SDK behavior
    // where close() does not resolve the prompt consumer.
    const query = new FakeClaudeQuery();
    (query as { close: () => void }).close = () => {
      query.closeCalls += 1;
    };

    let promptConsumerError: unknown = undefined;

    const layer = Layer.effect(
      ClaudeAdapter,
      Effect.gen(function* () {
        const claudeConfig = decodeClaudeSettings({});
        return yield* makeClaudeAdapter(claudeConfig, {
          createQuery: (input) => {
            // Simulate the SDK consuming the prompt iterable
            (async () => {
              try {
                for await (const _message of input.prompt) {
                  /* SDK processes user messages */
                }
              } catch (error) {
                promptConsumerError = error;
              }
            })();
            return query;
          },
        });
      }),
    ).pipe(
      Layer.provideMerge(
        ServerConfig.layerTest("/tmp/claude-adapter-test", {
          prefix: "cafe-claude-adapter-prompt-stop-",
        }),
      ),
      Layer.provideMerge(ServerSettingsService.layerTest()),
      Layer.provideMerge(NodeServices.layer),
    );

    return Effect.gen(function* () {
      const context = yield* Effect.context<never>();
      const runFork = Effect.runForkWith(context);

      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = runFork(
        Stream.runForEach(adapter.streamEvents, () => Effect.void),
      );

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      yield* adapter.stopSession(THREAD_ID);

      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* TestClock.adjust("50 millis");
      yield* Effect.yieldNow;

      runtimeEventsFiber.interruptUnsafe();

      assert.equal(
        promptConsumerError,
        undefined,
        `Prompt consumer should not receive a thrown error on session stop, ` +
          `but got: "${promptConsumerError instanceof Error ? promptConsumerError.message : String(promptConsumerError)}"`,
      );
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(layer),
    );
  });

  it.effect("forwards Claude task progress summaries for subagent updates", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const progressFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) => event.type === "task.progress",
      ).pipe(Stream.take(1), Stream.runCollect, Effect.forkChild);

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      harness.query.emit({
        type: "system",
        subtype: "task_progress",
        task_id: "task-subagent-1",
        description: "Running background teammate",
        summary: "Code reviewer checked the migration edge cases.",
        usage: {
          total_tokens: 123,
          tool_uses: 4,
          duration_ms: 987,
        },
        session_id: "sdk-session-task-summary",
        uuid: "task-progress-1",
      } as unknown as SDKMessage);
      const progressEvent = Array.from(yield* Fiber.join(progressFiber))[0];
      assert.equal(progressEvent?.type, "task.progress");
      if (progressEvent?.type === "task.progress") {
        assert.equal(
          progressEvent.payload.summary,
          "Code reviewer checked the migration edge cases.",
        );
        assert.equal(progressEvent.payload.description, "Running background teammate");
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "workflow snapshots retain omitted or rejected data and replace valid received counters",
    () => {
      const harness = makeHarness({ nativeVersion: "2.1.288", environment: {} });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const collected = yield* adapter.streamEvents.pipe(
          Stream.filter(isWorkflowTaskFixtureEvent),
          Stream.take(6),
          Stream.runCollect,
          Effect.forkChild,
        );
        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          runtimeMode: "approval-required",
        });
        emitWorkflowFixtureInit(harness.query);
        emitWorkflowFixtureStart(harness.query);
        const firstSnapshot = [
          ...workflowFixtureSnapshot(),
          {
            type: "workflow_agent",
            index: 2,
            phaseIndex: 1,
            label: "Validate model selection",
            model: "claude-opus-5-5",
            fallbackModel: "claude-sonnet-5-5",
            state: "done",
            tokens: 456,
            durationMs: 900,
          },
          {
            type: "workflow_agent",
            index: 3,
            phaseIndex: 1,
            label: "Failed attempt",
            model: "claude-sonnet-5-5",
            state: "error",
            tokens: 0,
            durationMs: 0,
          },
          {
            type: "workflow_agent",
            index: 4,
            phaseIndex: 1,
            label: "Queued attempt",
            model: "claude-sonnet-5-5",
          },
          {
            type: "workflow_agent",
            index: 5,
            phaseIndex: 1,
            label: "Starting attempt",
            model: "claude-sonnet-5-5",
            state: "start",
            tokens: 9,
            durationMs: 20,
          },
        ];
        const progress = (fields: Record<string, unknown>) =>
          emitWorkflowFixtureSystemMessage(harness.query, "task_progress", {
            task_id: "workflow-fixture-task",
            tool_use_id: "workflow-fixture-tool",
            description: "Qualify received workflow presentation",
            usage: { total_tokens: 579, tool_uses: 3, duration_ms: 900 },
            ...fields,
          });
        progress({ workflow_progress: firstSnapshot });
        progress({ summary: "Native pure-progress frame omits the snapshot" });
        progress({ workflow_progress: { unexpected: "not an array" } });
        progress({
          workflow_progress: Array.from({ length: 513 }, (_, index) => ({
            type: "workflow_phase",
            index: index + 1,
            title: "Excessive input",
          })),
        });
        progress({
          workflow_progress: workflowFixtureSnapshot("Next observed phase", 7),
          usage: { total_tokens: 7, tool_uses: 1, duration_ms: 500 },
        });
        const events = Array.from(yield* Fiber.join(collected));
        const provenance = {
          runtimeId: session.subagentRuntimeId!,
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          name: "Provider qualification",
        };
        const started = events[0];
        assert.equal(started?.type, "task.started");
        if (started?.type === "task.started")
          assert.equal(started.payload.taskType, "local_workflow");
        assert.deepEqual(events[0]?.payload.workflow, provenance);
        const admitted: RuntimeWorkflowPresentation = {
          ...provenance,
          phases: [{ index: 1, title: "Inspect provider boundaries", kind: "parallel" }],
          agents: [
            {
              index: 1,
              phaseIndex: 1,
              label: "Review provider",
              model: "claude-sonnet-5-5",
              status: "running",
              totalTokens: 123,
              durationMs: 500,
            },
            {
              index: 2,
              phaseIndex: 1,
              label: "Validate model selection",
              model: "claude-opus-5-5",
              fallbackModel: "claude-sonnet-5-5",
              status: "completed",
              totalTokens: 456,
              durationMs: 900,
            },
            {
              index: 3,
              phaseIndex: 1,
              label: "Failed attempt",
              model: "claude-sonnet-5-5",
              status: "failed",
              totalTokens: 0,
              durationMs: 0,
            },
            { index: 4, phaseIndex: 1, label: "Queued attempt", model: "claude-sonnet-5-5" },
            {
              index: 5,
              phaseIndex: 1,
              label: "Starting attempt",
              model: "claude-sonnet-5-5",
              status: "running",
              totalTokens: 9,
              durationMs: 20,
            },
          ],
          truncated: false,
        };
        for (const event of events.slice(1, 5)) assert.deepEqual(event.payload.workflow, admitted);
        assert.deepEqual(events[5]?.payload.workflow?.phases, [
          { index: 1, title: "Next observed phase", kind: "parallel" },
        ]);
        assert.equal(
          events[5]?.payload.workflow?.agents?.[0]?.totalTokens,
          7,
          "Snapshot counters replace rather than accumulate earlier received totals",
        );
        const finalProgress = events[5];
        assert.equal(finalProgress?.type, "task.progress");
        if (finalProgress?.type === "task.progress")
          assert.deepEqual(finalProgress.payload.usage, {
            total_tokens: 7,
            tool_uses: 1,
            duration_ms: 500,
          });
        assert.deepEqual(harness.query.stopTaskCalls, []);
        assert.deepEqual(harness.query.backgroundTaskCalls, []);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect(
    "workflow pre-init foreign and child frames cannot publish snapshots or rebind the native session",
    () => {
      const harness = makeHarness({ nativeVersion: "2.1.288", environment: {} });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        // The final same-owner progress edge is an ordered stream barrier. Every
        // preceding rejected frame has completed projection before collection ends.
        const collected = yield* adapter.streamEvents.pipe(
          Stream.takeUntil(
            (event) =>
              event.type === "task.progress" &&
              event.payload.summary === "Workflow ownership barrier",
          ),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "approval-required" });
        emitWorkflowFixtureStart(harness.query, {
          session_id: "pre-init-foreign",
          workflow_name: "Pre-init must stay inert",
        });
        emitWorkflowFixtureSystemMessage(harness.query, "task_progress", {
          task_id: "pre-init-task",
          session_id: "pre-init-foreign",
          workflow_progress: workflowFixtureSnapshot("Pre-init snapshot"),
        });
        emitWorkflowFixtureInit(harness.query);
        emitWorkflowFixtureStart(harness.query);
        for (const fields of [
          { session_id: "foreign-workflow-session" },
          { parent_tool_use_id: "nested-child-tool" },
          { session_id: "" },
        ]) {
          emitWorkflowFixtureStart(harness.query, {
            ...fields,
            task_id: "unadmitted-workflow-task",
            workflow_name: "Foreign workflow",
          });
          emitWorkflowFixtureSystemMessage(harness.query, "task_progress", {
            task_id: "workflow-fixture-task",
            description: "Unadmitted overwrite",
            workflow_progress: workflowFixtureSnapshot("Unadmitted overwrite"),
            ...fields,
          });
          emitWorkflowFixtureSystemMessage(harness.query, "task_notification", {
            task_id: "workflow-fixture-task",
            status: "completed",
            ...fields,
          });
        }
        emitWorkflowFixtureSystemMessage(harness.query, "task_progress", {
          task_id: "workflow-fixture-task",
          description: "Qualify received workflow presentation",
          summary: "Workflow ownership barrier",
          workflow_progress: workflowFixtureSnapshot(),
        });
        const events = Array.from(yield* Fiber.join(collected));
        const tasks = events.filter(isWorkflowTaskFixtureEvent);
        assert.deepEqual(
          tasks.map((event) => event.type),
          ["task.started", "task.progress"],
        );
        assert.deepEqual(tasks[1]?.payload.workflow?.phases, [
          { index: 1, title: "Inspect provider boundaries", kind: "parallel" },
        ]);
        const activeSession = (yield* adapter.listSessions())[0];
        // A fresh query with no submitted durable turn must not manufacture a
        // resumable history cursor merely because presentation frames arrived.
        assert.equal(activeSession?.resumeCursor, undefined);
        assert.deepEqual(
          events
            .filter((event) => event.type === "thread.started")
            .map((event) => event.payload.providerThreadId),
          [WORKFLOW_FIXTURE_SESSION_ID],
        );
        assert.equal(
          events.filter((event) => event.type === "thread.token-usage.updated").length,
          0,
        );
        assert.equal(harness.createInputs.length, 1);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect(
    "workflow snapshots use observed init version rather than the SDK or optimistic configured version",
    () => {
      const harness = makeHarness({ nativeVersion: "2.1.288", environment: {} });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const collected = yield* adapter.streamEvents.pipe(
          Stream.filter(isWorkflowTaskFixtureEvent),
          Stream.take(2),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "approval-required" });
        emitWorkflowFixtureInit(harness.query, "2.1.287");
        emitWorkflowFixtureStart(harness.query);
        emitWorkflowFixtureSystemMessage(harness.query, "task_progress", {
          task_id: "workflow-fixture-task",
          description: "Version gate",
          workflow_progress: workflowFixtureSnapshot(),
        });
        const events = Array.from(yield* Fiber.join(collected));
        assert.equal(events[1]?.payload.workflow?.name, "Provider qualification");
        assert.notProperty(events[1]?.payload.workflow ?? {}, "phases");
        assert.notProperty(events[1]?.payload.workflow ?? {}, "agents");
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect(
    "workflow ambient snapshots cannot replace or publish the last visible phase evidence",
    () => {
      const harness = makeHarness({ nativeVersion: "2.1.288", environment: {} });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const collected = yield* adapter.streamEvents.pipe(
          Stream.filter(isWorkflowTaskFixtureEvent),
          Stream.take(6),
          Stream.runCollect,
          Effect.forkChild,
        );
        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          runtimeMode: "approval-required",
        });
        emitWorkflowFixtureInit(harness.query);
        emitWorkflowFixtureStart(harness.query);
        emitWorkflowFixtureSystemMessage(harness.query, "task_progress", {
          task_id: "workflow-fixture-task",
          description: "Public workflow",
          workflow_progress: workflowFixtureSnapshot(),
        });
        emitWorkflowFixtureSystemMessage(harness.query, "task_updated", {
          task_id: "workflow-fixture-task",
          patch: { status: "running", ambient: true },
        });
        emitWorkflowFixtureSystemMessage(harness.query, "task_progress", {
          task_id: "workflow-fixture-task",
          description: "Ambient workflow",
          workflow_progress: workflowFixtureSnapshot("Ambient must not overwrite", 999),
        });
        emitWorkflowFixtureSystemMessage(harness.query, "task_updated", {
          task_id: "workflow-fixture-task",
          patch: { status: "running", ambient: false },
        });
        emitWorkflowFixtureSystemMessage(harness.query, "task_progress", {
          task_id: "workflow-fixture-task",
          description: "Visible again",
        });
        const events = Array.from(yield* Fiber.join(collected));
        assert.deepEqual(
          events.map((event) => event.payload.visibility),
          ["visible", "visible", "ambient", "ambient", "visible", "visible"],
        );
        for (const event of events.slice(2, 4))
          assert.deepEqual(event.payload.workflow, {
            runtimeId: session.subagentRuntimeId!,
            providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          });
        assert.deepEqual(events[4]?.payload.workflow, events[1]?.payload.workflow);
        assert.deepEqual(events[5]?.payload.workflow, events[1]?.payload.workflow);
        assert.notInclude(
          encodeProviderJsonString(events.map((event) => event.payload.workflow)),
          "Ambient must not overwrite",
        );
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect(
    "workflow terminal progress freezes and reused task ids do not borrow prior phase or control identities",
    () => {
      const harness = makeHarness({ nativeVersion: "2.1.288", environment: {} });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const collected = yield* adapter.streamEvents.pipe(
          Stream.filter(isWorkflowTaskFixtureEvent),
          Stream.take(6),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "approval-required" });
        emitWorkflowFixtureInit(harness.query);
        emitWorkflowFixtureStart(harness.query);
        const progress = (fields: Record<string, unknown>) =>
          emitWorkflowFixtureSystemMessage(harness.query, "task_progress", {
            task_id: "workflow-fixture-task",
            tool_use_id: "workflow-fixture-tool",
            description: "Workflow lifecycle",
            ...fields,
          });
        progress({ workflow_progress: workflowFixtureSnapshot() });
        emitWorkflowFixtureSystemMessage(harness.query, "task_notification", {
          task_id: "workflow-fixture-task",
          tool_use_id: "workflow-fixture-tool",
          status: "completed",
        });
        progress({ workflow_progress: workflowFixtureSnapshot("Late terminal overwrite", 999) });
        emitWorkflowFixtureStart(harness.query, {
          tool_use_id: "workflow-replacement-tool",
          workflow_name: "Replacement workflow",
        });
        progress({ workflow_progress: workflowFixtureSnapshot("Old incarnation overwrite", 888) });
        progress({ tool_use_id: "workflow-replacement-tool" });
        const events = Array.from(yield* Fiber.join(collected));
        assert.deepEqual(
          events.map((event) => event.type),
          [
            "task.started",
            "task.progress",
            "task.completed",
            "task.progress",
            "task.started",
            "task.progress",
          ],
        );
        assert.deepEqual(events[2]?.payload.workflow, events[1]?.payload.workflow);
        assert.deepEqual(events[3]?.payload.workflow, events[1]?.payload.workflow);
        assert.notProperty(events[3]?.payload, "individualTaskControl");
        for (const event of events.slice(4)) {
          assert.equal(event.payload.workflow?.name, "Replacement workflow");
          assert.notProperty(event.payload.workflow ?? {}, "phases");
          assert.notProperty(event.payload.workflow ?? {}, "agents");
        }
        assert.notEqual(
          events[4]?.payload.individualTaskControl?.capability.taskGeneration,
          events[0]?.payload.individualTaskControl?.capability.taskGeneration,
        );
        assert.notInclude(encodeProviderJsonString(events), "Late terminal overwrite");
        assert.notInclude(encodeProviderJsonString(events), "Old incarnation overwrite");
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("workflow copied raw and native logs omit every sensitive snapshot sibling", () => {
    const nativeEvents: Array<{ event?: { method?: string; payload?: unknown } }> = [];
    const harness = makeHarness({
      nativeVersion: "2.1.288",
      environment: {},
      nativeEventLogger: {
        filePath: "memory://workflow-redaction-fixture",
        write: (event) => {
          nativeEvents.push(event as (typeof nativeEvents)[number]);
          return Effect.void;
        },
        close: () => Effect.void,
      },
    });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const collected = yield* adapter.streamEvents.pipe(
        Stream.takeUntil(
          (event) =>
            event.type === "task.progress" &&
            event.payload.description === "Safe workflow description",
        ),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "approval-required" });
      const secret = "workflow-private-content-sentinel";
      // Diagnostic redaction runs before ownership rejection, including frames
      // that arrive before init or belong to another native conversation.
      emitWorkflowFixtureStart(harness.query, {
        session_id: "unadmitted-pre-init-session",
        prompt: secret,
        private_extension: secret,
      });
      emitWorkflowFixtureSystemMessage(harness.query, "task_progress", {
        task_id: "unadmitted-pre-init-task",
        workflow_progress: [{ type: "workflow_agent", index: 1, promptPreview: secret }],
        private_extension: secret,
      });
      emitWorkflowFixtureInit(harness.query);
      emitWorkflowFixtureSystemMessage(harness.query, "task_progress", {
        task_id: "unadmitted-foreign-task",
        session_id: "foreign-workflow-session",
        workflow_progress: [{ type: "workflow_agent", index: 1, promptPreview: secret }],
        private_extension: secret,
      });
      emitWorkflowFixtureSystemMessage(harness.query, "task_progress", {
        task_id: "",
        description: "Malformed workflow identity",
        workflow_progress: [{ type: "workflow_agent", index: 1, promptPreview: secret }],
        private_extension: secret,
      });
      emitWorkflowFixtureStart(harness.query, { task_id: "", prompt: secret, script: secret });
      emitWorkflowFixtureSystemMessage(harness.query, "task_notification", {
        task_id: "",
        task_type: "local_workflow",
        status: "completed",
        workflow_progress: [{ type: "workflow_agent", index: 1, resultPreview: secret }],
        private_extension: secret,
      });
      emitWorkflowFixtureSystemMessage(harness.query, "task_updated", {
        task_id: "",
        patch: { status: "running", promptPreview: secret, private_extension: secret },
        workflow_progress: [{ type: "workflow_agent", index: 1, resultPreview: secret }],
        private_extension: secret,
      });
      emitWorkflowFixtureStart(harness.query, {
        prompt: secret,
        script: secret,
        private_extension: { credential: secret },
      });
      emitWorkflowFixtureSystemMessage(harness.query, "task_progress", {
        task_id: "workflow-fixture-task",
        tool_use_id: "unbound-workflow-tool",
        description: "Rejected tool binding",
        workflow_progress: [{ type: "workflow_agent", index: 1, promptPreview: secret }],
        private_extension: secret,
      });
      emitWorkflowFixtureSystemMessage(harness.query, "task_progress", {
        task_id: "workflow-fixture-task",
        description: "Safe workflow description",
        workflow_progress: [
          {
            type: "workflow_phase",
            index: 1,
            title: "Review launch boundary",
            kind: "parallel",
            prompt: secret,
          },
          {
            type: "workflow_agent",
            index: 1,
            phaseIndex: 1,
            label: "Review provider",
            model: "claude-sonnet-5-5",
            state: "progress",
            tokens: 12,
            durationMs: 34,
            agentId: secret,
            promptPreview: secret,
            resultPreview: secret,
            lastToolSummary: secret,
            lastToolName: secret,
            error: secret,
            output_file: `/private/${secret}/journal`,
            script: secret,
            toolCalls: 4,
            private_extension: { credential: secret },
          },
          {
            type: "workflow_agent",
            index: 2,
            phaseIndex: 1,
            label: `token=${secret}`,
            model: `/private/${secret}/model`,
            state: "error",
          },
        ],
        private_extension: { credential: secret },
      });
      const events = Array.from(yield* Fiber.join(collected));
      const tasks = events.filter(isWorkflowTaskFixtureEvent);
      assert.lengthOf(tasks, 2);
      assert.isAtLeast(
        events.filter((event) => event.type === "runtime.warning").length,
        4,
        "All four rejected task subtypes exercise canonical warning-detail privacy",
      );
      assert.deepEqual(tasks[1]?.payload.workflow?.agents, [
        {
          index: 1,
          phaseIndex: 1,
          label: "Review provider",
          model: "claude-sonnet-5-5",
          status: "running",
          totalTokens: 12,
          durationMs: 34,
        },
        { index: 2, phaseIndex: 1, status: "failed" },
      ]);
      for (const event of events) {
        assert.notInclude(encodeProviderJsonString(event), secret);
        assert.notProperty((event.raw?.payload as object) ?? {}, "workflow_progress");
      }
      const progressPayload = nativeEvents.find(
        (entry) => entry.event?.method === "claude/system/task_progress",
      )?.event?.payload as Record<string, unknown>;
      assert.ok(progressPayload);
      assert.notProperty(progressPayload, "workflow_progress");
      assert.notInclude(encodeProviderJsonString(nativeEvents), secret);
      for (const field of [
        "agentId",
        "promptPreview",
        "resultPreview",
        "lastToolSummary",
        "output_file",
        "script",
        "private_extension",
      ]) {
        assert.notInclude(encodeProviderJsonString(events), `"${field}"`);
        assert.notInclude(encodeProviderJsonString(nativeEvents), `"${field}"`);
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("workflow retained snapshots have a separate finite 32-task budget", () => {
    const harness = makeHarness({ nativeVersion: "2.1.288", environment: {} });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      // Each of 33 distinct active tasks owns one start and one snapshot;
      // two final omission frames observe the oldest eviction and newest row.
      const collected = yield* adapter.streamEvents.pipe(
        Stream.filter(isWorkflowTaskFixtureEvent),
        Stream.take(68),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "approval-required" });
      emitWorkflowFixtureInit(harness.query);
      for (let index = 0; index <= 32; index++) {
        emitWorkflowFixtureStart(harness.query, {
          task_id: `workflow-budget-${index}`,
          tool_use_id: `workflow-budget-tool-${index}`,
        });
        emitWorkflowFixtureSystemMessage(harness.query, "task_progress", {
          task_id: `workflow-budget-${index}`,
          tool_use_id: `workflow-budget-tool-${index}`,
          description: `Workflow snapshot ${index}`,
          workflow_progress: workflowFixtureSnapshot(`Observed phase ${index}`, index),
        });
      }
      for (const index of [0, 32])
        emitWorkflowFixtureSystemMessage(harness.query, "task_progress", {
          task_id: `workflow-budget-${index}`,
          tool_use_id: `workflow-budget-tool-${index}`,
          description: `Workflow retained budget ${index}`,
        });
      const events = Array.from(yield* Fiber.join(collected));
      assert.deepEqual(events[1]?.payload.workflow?.phases, [
        { index: 1, title: "Observed phase 0", kind: "parallel" },
      ]);
      assert.equal(events[66]?.payload.workflow?.name, "Provider qualification");
      assert.notProperty(events[66]?.payload.workflow ?? {}, "phases");
      assert.notProperty(events[66]?.payload.workflow ?? {}, "agents");
      assert.deepEqual(events[67]?.payload.workflow?.phases, [
        { index: 1, title: "Observed phase 32", kind: "parallel" },
      ]);
      assert.equal(events[67]?.payload.workflow?.agents?.[0]?.totalTokens, 32);
      assert.equal(harness.createInputs.length, 1);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("redacts Claude plugin load errors before native and configured diagnostics", () => {
    const nativeEvents: Array<{ event?: { method?: string; payload?: unknown } }> = [];
    const harness = makeHarness({
      nativeEventLogger: {
        filePath: "memory://claude-plugin-diagnostics",
        write: (event) => {
          nativeEvents.push(event as (typeof nativeEvents)[number]);
          return Effect.void;
        },
        close: () => Effect.void,
      },
    });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const configuredFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) =>
          event.type === "session.configured" && event.raw?.method === "claude/system/init",
      ).pipe(Stream.take(5), Stream.runCollect, Effect.forkChild);
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "approval-required",
      });

      const secret = "must-not-persist-plugin-private-data";
      const privateError = {
        plugin: secret,
        message: `${secret} bearer credential`,
        path: `/private/${secret}/plugin`,
        unknown: { credential: secret },
      };
      // Fixtures cover .283's open-set categories, malformed mixed-version
      // input, a bounded large list, and legacy omission. No provider is run.
      const diagnostics = [
        {
          plugin_errors: [
            ...[
              "path-not-found",
              "manifest-validation-error",
              "dependency-unsatisfied",
              "hook-load-failed",
              "generic-error",
              `__proto__${secret}`,
            ].map((type) => Object.assign({ type }, privateError)),
            null,
          ],
        },
        {
          plugin_errors: Array.from({ length: 65 }, () => ({
            ...privateError,
            type: "generic-error",
          })),
        },
        { plugin_errors: privateError },
        { plugin_error_summary: { forged: secret } },
        { plugin_errors: [] },
      ];
      for (const fields of diagnostics) {
        harness.query.emit({
          type: "system",
          subtype: "init",
          apiKeySource: "none",
          claude_code_version: "2.1.283",
          cwd: "/fixture",
          tools: [],
          mcp_servers: [],
          model: "claude-sonnet-5",
          permissionMode: "default",
          slash_commands: [],
          output_style: "default",
          skills: [],
          plugins: [],
          uuid: "00000000-0000-4000-8000-000000000000",
          session_id: "sdk-session-plugin-diagnostics",
          ...fields,
        } as SDKMessage);
      }

      const configuredEvents = Array.from(yield* Fiber.join(configuredFiber));
      const nativePayloads = nativeEvents
        .filter((record) => record.event?.method === "claude/system/init")
        .map((record) => record.event?.payload as Record<string, unknown>);
      assert.lengthOf(nativePayloads, diagnostics.length);
      const expectedCategories = {
        "path-not-found": 1,
        "manifest-validation-error": 1,
        "dependency-unsatisfied": 1,
        "hook-load-failed": 1,
        "generic-error": 2,
        malformed: 1,
        uninspected: 0,
      };
      for (const [index, event] of configuredEvents.entries()) {
        assert.equal(event.type, "session.configured");
        if (event.type !== "session.configured") continue;
        const config = event.payload.config;
        const native = nativePayloads[index];
        const raw = event.raw?.payload as Record<string, unknown>;
        for (const payload of [config, native, raw]) {
          assert.notProperty(payload, "plugin_errors");
          assert.notInclude(encodeProviderJsonString(payload), secret);
          assert.equal(payload?.model, "claude-sonnet-5");
          assert.deepEqual(payload?.plugin_error_summary, config.plugin_error_summary);
        }
        const summary = config.plugin_error_summary as
          | { count: number; categories: Record<string, number> }
          | undefined;
        if (index === 0) {
          assert.deepEqual(summary, { count: 7, categories: expectedCategories });
        } else if (index === 1) {
          assert.equal(summary?.count, 65);
          assert.equal(summary?.categories["generic-error"], 64);
          assert.equal(summary?.categories.uninspected, 1);
        } else if (index === 2) {
          assert.equal(summary?.count, 1);
          assert.equal(summary?.categories.malformed, 1);
        } else if (index === 3) {
          assert.notProperty(config, "plugin_error_summary");
        } else {
          assert.equal(summary?.count, 0);
          assert.equal(
            Object.values(summary?.categories ?? {}).every((count) => count === 0),
            true,
          );
        }
      }
      assert.notInclude(encodeProviderJsonString(configuredEvents), secret);
      assert.notInclude(encodeProviderJsonString(nativeEvents), secret);
      assert.lengthOf(harness.query.interruptCalls, 0);
      assert.equal(harness.query.closeCalls, 0);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("bounds provider-authored task and hook text in canonical and native records", () => {
    const nativeEvents: Array<{
      event?: {
        method?: string;
        payload?: unknown;
      };
    }> = [];
    const harness = makeHarness({
      nativeEventLogger: {
        filePath: "memory://claude-bounded-native-events",
        write: (event) => {
          nativeEvents.push(event as (typeof nativeEvents)[number]);
          return Effect.void;
        },
        close: () => Effect.void,
      },
    });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const boundedEventsFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) => event.type === "task.progress" || event.type === "hook.completed",
      ).pipe(Stream.take(2), Stream.runCollect, Effect.forkChild);

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "exercise bounded provider text",
        attachments: [],
      });

      const longDescription = "d".repeat(20_000);
      const longSummary = "s".repeat(20_000);
      const longToolName = "t".repeat(2_000);
      const longHookOutput = "h".repeat(24_000);
      const opaqueMultibyteTaskId = `${"🔐".repeat(600)}provider-secret-tail`;
      const unknownSecret = "must-not-survive-native-allowlisting";
      harness.query.emit({
        type: "system",
        subtype: "task_progress",
        task_id: opaqueMultibyteTaskId,
        description: longDescription,
        summary: longSummary,
        last_tool_name: longToolName,
        usage: {
          total_tokens: Number.MAX_VALUE,
          tool_uses: -3,
          duration_ms: 1,
          secret_usage_field: unknownSecret,
          nested: { secret: unknownSecret },
        },
        secret_provider_field: unknownSecret,
        session_id: "sdk-session-bounded-provider-text",
        uuid: "task-bounded-provider-text-progress",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "hook_response",
        hook_id: "hook-bounded-provider-text",
        hook_name: "PostToolUse",
        hook_event: "PostToolUse",
        output: longHookOutput,
        stdout: longHookOutput,
        stderr: longHookOutput,
        outcome: "success",
        secret_provider_field: unknownSecret,
        session_id: "sdk-session-bounded-provider-text",
        uuid: "hook-bounded-provider-text-response",
      } as unknown as SDKMessage);

      const boundedEvents = Array.from(yield* Fiber.join(boundedEventsFiber));
      const taskEvent = boundedEvents.find((event) => event.type === "task.progress");
      assert.equal(taskEvent?.type, "task.progress");
      if (taskEvent?.type === "task.progress") {
        assert.lengthOf(taskEvent.payload.description ?? "", 1_000);
        // Canonical one-line display text also passes through Cafe's stricter
        // 2,000-character diagnostic-line cap. Raw/native diagnostics retain
        // the adapter's separate 4,000-character task-summary ceiling.
        assert.lengthOf(taskEvent.payload.summary ?? "", 2_000);
        assert.lengthOf(taskEvent.payload.lastToolName ?? "", 256);
        assert.deepEqual(taskEvent.payload.usage, {
          total_tokens: Number.MAX_SAFE_INTEGER,
          tool_uses: 0,
          duration_ms: 1,
        });
        const rawPayload = taskEvent.raw?.payload as Record<string, unknown> | undefined;
        assert.lengthOf(String(rawPayload?.description ?? ""), 1_000);
        assert.lengthOf(String(rawPayload?.summary ?? ""), 4_000);
        assert.lengthOf(String(rawPayload?.last_tool_name ?? ""), 256);
        assert.match(String(rawPayload?.task_id ?? ""), /^sha256:[a-f0-9]{64}$/);
        assert.notInclude(encodeProviderJsonString(rawPayload), "provider-secret-tail");
        assert.notProperty(rawPayload ?? {}, "secret_provider_field");
        assert.notInclude(encodeProviderJsonString(rawPayload?.usage), "secret_usage_field");
      }

      const hookEvent = boundedEvents.find((event) => event.type === "hook.completed");
      assert.equal(hookEvent?.type, "hook.completed");
      if (hookEvent?.type === "hook.completed") {
        assert.lengthOf(hookEvent.payload.output ?? "", 16_000);
        assert.lengthOf(hookEvent.payload.stdout ?? "", 16_000);
        assert.lengthOf(hookEvent.payload.stderr ?? "", 16_000);
        const rawPayload = hookEvent.raw?.payload as Record<string, unknown> | undefined;
        assert.lengthOf(String(rawPayload?.output ?? ""), 16_000);
        assert.lengthOf(String(rawPayload?.stdout ?? ""), 16_000);
        assert.lengthOf(String(rawPayload?.stderr ?? ""), 16_000);
        assert.match(String(rawPayload?.hook_id ?? ""), /^sha256:[a-f0-9]{64}$/);
        assert.notProperty(rawPayload ?? {}, "secret_provider_field");
      }

      for (const method of [
        "claude/system/task_progress",
        "claude/system/hook_response",
      ] as const) {
        const payload = nativeEvents.find((record) => record.event?.method === method)?.event
          ?.payload as Record<string, unknown> | undefined;
        assert.ok(payload, `Expected a native record for ${method}.`);
        if (method === "claude/system/task_progress") {
          assert.lengthOf(String(payload?.description ?? ""), 1_000);
          assert.lengthOf(String(payload?.summary ?? ""), 4_000);
          assert.lengthOf(String(payload?.last_tool_name ?? ""), 256);
          assert.match(String(payload?.task_id ?? ""), /^sha256:[a-f0-9]{64}$/);
          assert.notInclude(encodeProviderJsonString(payload), "provider-secret-tail");
          assert.notProperty(payload ?? {}, "secret_provider_field");
          assert.notInclude(encodeProviderJsonString(payload?.usage), "secret_usage_field");
        } else {
          assert.lengthOf(String(payload?.output ?? ""), 16_000);
          assert.lengthOf(String(payload?.stdout ?? ""), 16_000);
          assert.lengthOf(String(payload?.stderr ?? ""), 16_000);
          assert.match(String(payload?.hook_id ?? ""), /^sha256:[a-f0-9]{64}$/);
          assert.notProperty(payload ?? {}, "secret_provider_field");
        }
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("allowlists task lifecycle fields in native diagnostics", () => {
    const nativeEvents: Array<{ event?: { method?: string; payload?: unknown } }> = [];
    const harness = makeHarness({
      nativeEventLogger: {
        filePath: "memory://claude-allowlisted-native-events",
        write: (event) => {
          nativeEvents.push(event as (typeof nativeEvents)[number]);
          return Effect.void;
        },
        close: () => Effect.void,
      },
    });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const eventsFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) =>
          event.type === "task.started" ||
          event.type === "task.progress" ||
          event.type === "task.completed",
      ).pipe(Stream.take(4), Stream.runCollect, Effect.forkChild);
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      const sentinel = "provider-private-sentinel";
      harness.query.emit({
        type: "system",
        subtype: "task_started",
        task_id: "native-task-start",
        tool_use_id: "native-tool-start",
        description: "Native allowlist task",
        prompt: sentinel,
        secret_provider_field: sentinel,
        session_id: "native-session",
        uuid: "native-start-uuid",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "task_updated",
        task_id: "native-task-start",
        patch: { status: "running", summary: "Still running", secret_patch_field: sentinel },
        secret_provider_field: sentinel,
        session_id: "native-session",
        uuid: "native-update-uuid",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "task_notification",
        task_id: "native-task-start",
        status: "completed",
        summary: "Done",
        resource_links: [
          {
            uri: "mcp://private-provider/report?bearer=do-not-persist",
            name: "report",
            description: "Provider report",
            mimeType: "text/markdown",
            annotations: { secret: sentinel },
          },
          {
            uri: "mcp://private-provider/report?bearer=do-not-persist",
            name: "duplicate-report",
          },
          { uri: "mcp://missing-name" },
          { uri: `mcp://${"x".repeat(17_000)}`, name: "oversized-uri" },
          ...Array.from({ length: 55 }, (_, index) => ({
            uri: `mcp://private-provider/extra-${index}`,
            name: `extra-${index}`,
          })),
        ],
        output_file: sentinel,
        secret_provider_field: sentinel,
        session_id: "native-session",
        uuid: "native-notification-uuid",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [
          {
            task_id: "native-background-task",
            description: "Background task",
            secret_task_field: sentinel,
          },
        ],
        secret_provider_field: sentinel,
        session_id: "native-session",
        uuid: "native-background-uuid",
      } as unknown as SDKMessage);

      const taskEvents = Array.from(yield* Fiber.join(eventsFiber));
      for (const method of [
        "claude/system/task_started",
        "claude/system/task_updated",
        "claude/system/task_notification",
        "claude/system/background_tasks_changed",
      ]) {
        const payload = nativeEvents.find((record) => record.event?.method === method)?.event
          ?.payload as Record<string, unknown> | undefined;
        assert.ok(payload, `Expected a native record for ${method}.`);
        assert.notInclude(encodeProviderJsonString(payload), sentinel);
        assert.notProperty(payload ?? {}, "secret_provider_field");
      }
      const startPayload = nativeEvents.find(
        (record) => record.event?.method === "claude/system/task_started",
      )?.event?.payload as Record<string, unknown>;
      assert.notProperty(startPayload, "prompt");
      const notificationPayload = nativeEvents.find(
        (record) => record.event?.method === "claude/system/task_notification",
      )?.event?.payload as Record<string, unknown>;
      assert.notProperty(notificationPayload, "output_file");
      assert.notInclude(encodeProviderJsonString(notificationPayload), "mcp://private-provider");
      assert.notInclude(encodeProviderJsonString(notificationPayload), "bearer=do-not-persist");
      const completed = taskEvents.find((event) => event.type === "task.completed");
      assert.equal(completed?.type, "task.completed");
      if (completed?.type === "task.completed") {
        assert.lengthOf(completed.payload.resourceLinks ?? [], 50);
        assert.notInclude(encodeProviderJsonString(completed.payload.resourceLinks), sentinel);
        assert.deepInclude(completed.payload.resourceLinks?.[0] ?? {}, {
          name: "report",
          description: "Provider report",
          mimeType: "text/markdown",
          scheme: "mcp",
        });
        assert.match(
          String(completed.payload.resourceLinks?.[0]?.referenceId),
          /^sha256:[a-f0-9]{64}$/,
        );
      }
      const updatePayload = nativeEvents.find(
        (record) => record.event?.method === "claude/system/task_updated",
      )?.event?.payload as { patch?: Record<string, unknown> };
      assert.notProperty(updatePayload.patch ?? {}, "secret_patch_field");
      const backgroundPayload = nativeEvents.find(
        (record) => record.event?.method === "claude/system/background_tasks_changed",
      )?.event?.payload as { tasks?: Array<Record<string, unknown>> };
      assert.notProperty(backgroundPayload.tasks?.[0] ?? {}, "secret_task_field");
      const serializedNativeEvents = encodeProviderJsonString(nativeEvents);
      assert.notInclude(serializedNativeEvents, "native-session");
      assert.notInclude(serializedNativeEvents, "native-tool-start");
      assert.notInclude(serializedNativeEvents, "native-start-uuid");
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "preserves structured Claude subagent presentation across task lifecycle events",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const taskEventsFiber = yield* Stream.filter(
          adapter.streamEvents,
          (event) =>
            event.type === "task.started" ||
            event.type === "task.progress" ||
            event.type === "task.completed",
        ).pipe(Stream.take(8), Stream.runCollect, Effect.forkChild);

        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
        });

        // A local_agent task carries the provider's durable task id, human task
        // description, agent role, and original objective. Every later edge must
        // repeat that presentation so bounded activity snapshots can render the
        // subagent without retaining the original task_started event forever.
        harness.query.emit({
          type: "system",
          subtype: "task_started",
          task_id: "task-structured-subagent",
          tool_use_id: "tool-structured-subagent",
          description: "Audit the provider lifecycle",
          subagent_type: "code-reviewer",
          task_type: "local_agent",
          prompt: "Inspect every task event mapping and report exact lifecycle gaps.",
          spawn_depth: 1,
          session_id: "sdk-session-structured-subagent",
          uuid: "task-structured-subagent-started",
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "system",
          subtype: "task_progress",
          task_id: "task-structured-subagent",
          tool_use_id: "tool-structured-subagent",
          description: "Checking terminal task status handling.",
          subagent_type: "code-reviewer",
          summary: "Checking terminal task status handling.",
          usage: {
            total_tokens: 512,
            tool_uses: 3,
            duration_ms: 4_200,
          },
          last_tool_name: "Read",
          session_id: "sdk-session-structured-subagent",
          uuid: "task-structured-subagent-progress",
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "system",
          subtype: "task_updated",
          task_id: "task-structured-subagent",
          patch: {
            status: "paused",
          },
          session_id: "sdk-session-structured-subagent",
          uuid: "task-structured-subagent-paused",
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "system",
          subtype: "task_notification",
          task_id: "task-structured-subagent",
          tool_use_id: "tool-structured-subagent",
          status: "completed",
          output_file: "/tmp/structured-subagent-output",
          summary: "Provider lifecycle audit complete.",
          usage: {
            total_tokens: 768,
            tool_uses: 5,
            duration_ms: 6_400,
          },
          session_id: "sdk-session-structured-subagent",
          uuid: "task-structured-subagent-completed",
        } as unknown as SDKMessage);

        // Bash and other generic SDK tasks share task_* lifecycle frames. They
        // must remain ordinary task activity instead of receiving an avatar or
        // being counted as a nested agent merely because they have a task id.
        harness.query.emit({
          type: "system",
          subtype: "task_started",
          task_id: "task-generic-bash",
          tool_use_id: "tool-generic-bash",
          description: "Build desktop assets",
          task_type: "local_bash",
          session_id: "sdk-session-structured-subagent",
          uuid: "task-generic-bash-started",
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "system",
          subtype: "task_progress",
          task_id: "task-generic-bash",
          tool_use_id: "tool-generic-bash",
          description: "Build desktop assets",
          summary: "Compiling renderer chunks.",
          usage: {
            total_tokens: 0,
            tool_uses: 1,
            duration_ms: 1_200,
          },
          last_tool_name: "Bash",
          session_id: "sdk-session-structured-subagent",
          uuid: "task-generic-bash-progress",
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "system",
          subtype: "task_updated",
          task_id: "task-generic-bash",
          patch: {
            status: "running",
          },
          session_id: "sdk-session-structured-subagent",
          uuid: "task-generic-bash-updated",
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "system",
          subtype: "task_notification",
          task_id: "task-generic-bash",
          tool_use_id: "tool-generic-bash",
          status: "completed",
          output_file: "/tmp/generic-bash-output",
          summary: "Desktop assets built.",
          session_id: "sdk-session-structured-subagent",
          uuid: "task-generic-bash-completed",
        } as unknown as SDKMessage);

        const taskEvents = Array.from(yield* Fiber.join(taskEventsFiber));
        const structuredEvents = taskEvents.filter(
          (event) => event.payload.taskId === RuntimeTaskId.make("task-structured-subagent"),
        );
        assert.equal(structuredEvents.length, 4);
        const progress = structuredEvents[1];
        assert.ok(progress?.type === "task.progress");
        assert.equal(progress.payload.description, "Checking terminal task status handling.");
        assert.equal(progress.payload.summary, progress.payload.description);

        const expectedStartedAt = structuredEvents[0]?.payload.subagent?.startedAt;
        assert.ok(expectedStartedAt);
        const expectedRuntimeId = (yield* adapter.listSessions())[0]?.subagentRuntimeId;
        assert.ok(expectedRuntimeId);
        const expectedStatuses = ["active", "active", "waiting", "completed"] as const;
        for (const [index, event] of structuredEvents.entries()) {
          assert.deepEqual(event.payload.subagent, {
            threadId: "task-structured-subagent",
            label: "Audit the provider lifecycle",
            role: "code-reviewer",
            objective: "Inspect every task event mapping and report exact lifecycle gaps.",
            status: expectedStatuses[index],
            startedAt: expectedStartedAt,
            runtimeId: expectedRuntimeId,
          });
        }

        const genericEvents = taskEvents.filter(
          (event) => event.payload.taskId === RuntimeTaskId.make("task-generic-bash"),
        );
        assert.equal(genericEvents.length, 4);
        assert.equal(
          genericEvents.every((event) => event.payload.subagent === undefined),
          true,
        );
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("retracts and restores ambient tasks on their original owning turn", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const taskEventsFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) =>
          event.type === "task.started" ||
          event.type === "task.progress" ||
          event.type === "task.completed",
      ).pipe(Stream.take(5), Stream.runCollect, Effect.forkChild);
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "watch task visibility",
        attachments: [],
      });

      harness.query.emit({
        type: "system",
        subtype: "task_started",
        task_id: "task-ambient-flip",
        tool_use_id: "tool-ambient-flip",
        description: "Watch the live update feed",
        subagent_type: "watcher",
        task_type: "local_agent",
        spawn_depth: 1,
        session_id: "sdk-session-ambient-flip",
        uuid: "task-ambient-visible-start",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [
          {
            task_id: "task-ambient-flip",
            task_type: "local_agent",
            description: "Watch the live update feed",
            ambient: true,
          },
        ],
        session_id: "sdk-session-ambient-flip",
        uuid: "task-ambient-retracted",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [
          {
            task_id: "task-ambient-flip",
            task_type: "local_agent",
            description: "Watch the live update feed",
            ambient: false,
          },
        ],
        session_id: "sdk-session-ambient-flip",
        uuid: "task-ambient-restored",
      } as unknown as SDKMessage);
      // A late patch can turn a previously visible task into transcript-hidden
      // work without completing it. Cafe must emit the authoritative ambient
      // visibility edge against the original owner turn before suppressing any
      // nested transcript frames.
      harness.query.emit({
        type: "system",
        subtype: "task_updated",
        task_id: "task-ambient-flip",
        patch: {
          status: "running",
          skip_transcript: true,
        },
        session_id: "sdk-session-ambient-flip",
        uuid: "task-skip-transcript-retracted",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "task_notification",
        task_id: "task-ambient-flip",
        tool_use_id: "tool-ambient-flip",
        status: "completed",
        output_file: "/tmp/ambient-output",
        summary: "Watcher stopped quietly.",
        ambient: true,
        session_id: "sdk-session-ambient-flip",
        uuid: "task-ambient-terminal",
      } as unknown as SDKMessage);

      const events = Array.from(yield* Fiber.join(taskEventsFiber));
      assert.deepEqual(
        events.map((event) => [event.type, event.payload.visibility, event.turnId]),
        [
          ["task.started", "visible", turn.turnId],
          ["task.progress", "ambient", turn.turnId],
          ["task.progress", "visible", turn.turnId],
          ["task.progress", "ambient", turn.turnId],
          ["task.completed", "ambient", turn.turnId],
        ],
      );
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("reconciles shrinking background snapshots without fabricating completion", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const eventsFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) => event.type === "task.progress" || event.type === "task.completed",
      ).pipe(Stream.take(5), Stream.runCollect, Effect.forkChild);
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "reconcile background snapshot membership",
        attachments: [],
      });
      emitWorkflowFixtureInit(harness.query, "2.1.288", "snapshot-session");

      const snapshotTaskA = {
        task_id: "snapshot-a",
        task_type: "local_agent",
        subagent_type: "reviewer",
        spawn_depth: 1,
        description: "Review snapshot-a",
      };
      const snapshotTaskB = {
        ...snapshotTaskA,
        task_id: "snapshot-b",
        description: "Review snapshot-b",
      };
      harness.query.emit({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [snapshotTaskA, snapshotTaskB],
        session_id: "snapshot-session",
        uuid: "snapshot-full",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [snapshotTaskA],
        session_id: "snapshot-session",
        uuid: "snapshot-shrunk",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [],
        session_id: "snapshot-session",
        uuid: "snapshot-empty",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "task_notification",
        task_id: "snapshot-b",
        status: "completed",
        summary: "Review B completed.",
        session_id: "snapshot-session",
        uuid: "snapshot-b-terminal",
      } as unknown as SDKMessage);

      const events = Array.from(yield* Fiber.join(eventsFiber));
      assert.equal(
        new Set(events.map((event) => event.eventId)).size,
        events.length,
        "Each snapshot member and retraction must own a distinct durable event identity",
      );
      assert.deepEqual(
        events.map((event) => [String(event.payload.taskId), event.type, event.payload.visibility]),
        [
          ["snapshot-a", "task.progress", "visible"],
          ["snapshot-b", "task.progress", "visible"],
          ["snapshot-b", "task.progress", "ambient"],
          ["snapshot-a", "task.progress", "ambient"],
          ["snapshot-b", "task.completed", "visible"],
        ],
      );
      assert.equal(
        events.every((event) => event.turnId === turn.turnId),
        true,
      );
      assert.equal(
        events.filter((event) => event.type === "task.completed").length,
        1,
        "snapshot removal itself must never invent a terminal edge",
      );
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("keeps a terminal task completed when its shrinking snapshot arrives later", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const context = yield* Effect.context<never>();
      const runFork = Effect.runForkWith(context);
      const adapter = yield* ClaudeAdapter;
      const runtimeEvents: Array<ProviderRuntimeEvent> = [];
      const runtimeEventsFiber = runFork(
        Stream.runForEach(adapter.streamEvents, (event) =>
          Effect.sync(() => {
            runtimeEvents.push(event);
          }),
        ),
      );
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "verify terminal-before-snapshot ordering",
        attachments: [],
      });
      emitWorkflowFixtureInit(harness.query, "2.1.288", "terminal-before-shrink-session");

      harness.query.emit({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [
          {
            task_id: "terminal-before-shrink",
            task_type: "local_agent",
            description: "Finish before the level snapshot shrinks",
          },
        ],
        session_id: "terminal-before-shrink-session",
        uuid: "terminal-before-shrink-full",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "task_notification",
        task_id: "terminal-before-shrink",
        status: "completed",
        summary: "Finished before snapshot reconciliation.",
        session_id: "terminal-before-shrink-session",
        uuid: "terminal-before-shrink-completed",
      } as unknown as SDKMessage);
      // SDK 0.3.251 permits this level update to follow the terminal edge. It
      // must not emit an ambient progress row that deletes the completed row.
      harness.query.emit({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [],
        session_id: "terminal-before-shrink-session",
        uuid: "terminal-before-shrink-empty",
      } as unknown as SDKMessage);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      const targetEvents = runtimeEvents.filter(
        (event) =>
          (event.type === "task.progress" || event.type === "task.completed") &&
          event.payload.taskId === RuntimeTaskId.make("terminal-before-shrink"),
      );
      assert.deepEqual(
        targetEvents.map((event) =>
          event.type === "task.progress" || event.type === "task.completed"
            ? [event.type, event.payload.visibility, event.turnId]
            : [event.type, undefined, event.turnId],
        ),
        [
          ["task.progress", "visible", turn.turnId],
          ["task.completed", "visible", turn.turnId],
        ],
      );
      runtimeEventsFiber.interruptUnsafe();
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("preserves provider ambient authority across snapshot omission and completion", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const targetEventsFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) =>
          (event.type === "task.progress" || event.type === "task.completed") &&
          event.payload.taskId === RuntimeTaskId.make("provider-ambient-omission"),
      ).pipe(Stream.take(3), Stream.runCollect, Effect.forkChild);
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      emitWorkflowFixtureInit(harness.query, "2.1.288", "provider-ambient-omission-session");

      harness.query.emit({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [
          {
            task_id: "provider-ambient-omission",
            description: "Refresh hidden provider metadata",
            ambient: true,
          },
        ],
        session_id: "provider-ambient-omission-session",
        uuid: "provider-ambient-omission-full",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [],
        session_id: "provider-ambient-omission-session",
        uuid: "provider-ambient-omission-empty",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "task_notification",
        task_id: "provider-ambient-omission",
        status: "completed",
        summary: "Hidden metadata refresh completed.",
        session_id: "provider-ambient-omission-session",
        uuid: "provider-ambient-omission-completed",
      } as unknown as SDKMessage);

      const targetEvents = Array.from(yield* Fiber.join(targetEventsFiber));
      assert.deepEqual(
        targetEvents.map((event) =>
          event.type === "task.progress" || event.type === "task.completed"
            ? [event.type, event.payload.visibility]
            : [event.type, undefined],
        ),
        [
          ["task.progress", "ambient"],
          ["task.progress", "ambient"],
          ["task.completed", "ambient"],
        ],
      );
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("retracts an omitted task before a full replacement snapshot can evict it", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const targetEventsFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) =>
          event.type === "task.progress" &&
          event.payload.taskId === RuntimeTaskId.make("full-snapshot-eviction-target"),
      ).pipe(Stream.take(2), Stream.runCollect, Effect.forkChild);
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      emitWorkflowFixtureInit(harness.query, "2.1.288", "full-snapshot-eviction-session");

      harness.query.emit({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [
          {
            task_id: "full-snapshot-eviction-target",
            description: "Visible task omitted by the next snapshot",
          },
        ],
        session_id: "full-snapshot-eviction-session",
        uuid: "full-snapshot-eviction-initial",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: Array.from({ length: 4_096 }, (_, index) => ({
          task_id: `full-snapshot-replacement-${index}`,
          description: `Replacement ${index}`,
        })),
        session_id: "full-snapshot-eviction-session",
        uuid: "full-snapshot-eviction-replacement",
      } as unknown as SDKMessage);

      const targetEvents = Array.from(yield* Fiber.join(targetEventsFiber));
      assert.deepEqual(
        targetEvents.map((event) =>
          event.type === "task.progress"
            ? [event.type, event.payload.visibility]
            : [event.type, undefined],
        ),
        [
          ["task.progress", "visible"],
          ["task.progress", "ambient"],
        ],
      );
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "fences resumed Claude task runs and correlates agent ids only through exact task tools",
    () => {
      const harness = makeHarness({ nativeVersion: "2.1.295", environment: {} });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          runtimeMode: "approval-required",
        });
        const turn = yield* adapter.sendTurn({ threadId: THREAD_ID, input: "work" });
        const observed: ProviderRuntimeEvent[] = [];
        const done = yield* Deferred.make<void>();
        yield* adapter.streamEvents.pipe(
          Stream.runForEach((event) =>
            Effect.gen(function* () {
              observed.push(event);
              if (event.type === "task.progress" && event.payload.summary === "Exact current run")
                yield* Deferred.succeed(done, undefined);
            }),
          ),
          Effect.forkChild,
        );
        emitWorkflowFixtureInit(harness.query, "2.1.295");
        for (const task_id of ["known-parent", "different-parent"]) {
          emitWorkflowFixtureSystemMessage(harness.query, "task_started", {
            task_id,
            run_id: "001",
            tool_use_id: `${task_id}-tool`,
            task_type: "local_agent",
            description: task_id,
          });
        }
        const legacy = {
          task_id: "legacy-explicit-run",
          task_type: "local_agent",
          tool_use_id: "legacy-tool",
          description: "Legacy task",
        };
        emitWorkflowFixtureSystemMessage(harness.query, "task_started", legacy);
        emitWorkflowFixtureSystemMessage(harness.query, "task_started", {
          ...legacy,
          run_id: "002",
        });
        const child = {
          task_id: "stable-child-task",
          task_type: "local_agent",
          description: "Child",
          parent_task_id: "known-parent",
        };
        emitWorkflowFixtureSystemMessage(harness.query, "task_started", {
          ...child,
          run_id: "001",
          tool_use_id: "old-child-tool",
        });
        // A resume is a new control incarnation even if its previous task has
        // not emitted a terminal bookend yet. Its native task id stays stable.
        emitWorkflowFixtureSystemMessage(harness.query, "task_started", {
          ...child,
          run_id: "002",
          tool_use_id: "current-child-tool",
        });
        for (const fields of [
          { run_id: "001", tool_use_id: "old-child-tool" },
          { tool_use_id: "current-child-tool" },
          { run_id: "003", tool_use_id: "current-child-tool" },
          { run_id: "002", tool_use_id: "current-child-tool", session_id: "foreign-session" },
        ])
          emitWorkflowFixtureSystemMessage(harness.query, "task_notification", {
            ...child,
            ...fields,
            status: "completed",
            summary: "Rejected result",
            output_file: "",
          });
        emitWorkflowFixtureSystemMessage(harness.query, "task_started", {
          ...child,
          run_id: "001",
          tool_use_id: "old-child-tool",
        });
        emitWorkflowFixtureSystemMessage(harness.query, "task_updated", {
          task_id: child.task_id,
          run_id: "001",
          patch: { status: "failed", description: "Stale patch" },
        });
        emitWorkflowFixtureSystemMessage(harness.query, "task_updated", {
          task_id: child.task_id,
          run_id: "002",
          patch: { status: "running", description: "Current patch" },
        });
        emitWorkflowFixtureSystemMessage(harness.query, "background_tasks_changed", {
          tasks: [{ ...child, run_id: "002" }],
        });
        // A mixed stale level cannot retract or overwrite the current run.
        emitWorkflowFixtureSystemMessage(harness.query, "background_tasks_changed", {
          tasks: [{ ...child, run_id: "001", description: "Stale level" }],
        });
        emitWorkflowFixtureSystemMessage(harness.query, "task_progress", {
          ...child,
          run_id: "002",
          parent_task_id: "different-parent",
          tool_use_id: "current-child-tool",
          summary: "Wrong parent",
          usage: { total_tokens: 1, tool_uses: 0, duration_ms: 1 },
        });
        const assistant = (agent_id: string, parent_tool_use_id: string | null, text: string) =>
          ({
            type: "assistant",
            agent_id,
            parent_tool_use_id,
            session_id: WORKFLOW_FIXTURE_SESSION_ID,
            uuid: `agent-frame-${text}`,
            message: {
              id: `message-${text}`,
              role: "assistant",
              content: [{ type: "text", text }],
            },
          }) as unknown as SDKMessage;
        harness.query.emit(assistant(child.task_id, "contradictory-tool", "Wrong tool"));
        harness.query.emit(assistant("unbound-agent", null, "Unknown agent"));
        harness.query.emit(assistant(child.task_id, null, "Exact agent task summary"));
        emitWorkflowFixtureSystemMessage(harness.query, "task_progress", {
          task_id: child.task_id,
          run_id: "002",
          tool_use_id: "current-child-tool",
          description: "Current patch",
          summary: "Exact current run",
          usage: { total_tokens: 2, tool_uses: 1, duration_ms: 2 },
        });
        yield* Deferred.await(done);
        const starts = observed.filter(
          (event) => event.type === "task.started" && event.payload.taskId === child.task_id,
        );
        assert.equal(starts.length, 2);
        const legacyStarts = observed.filter(
          (event) => event.type === "task.started" && event.payload.taskId === legacy.task_id,
        );
        assert.equal(legacyStarts.length, 2);
        if (legacyStarts[0]?.type !== "task.started" || legacyStarts[1]?.type !== "task.started")
          throw new Error("Missing legacy upgrade starts");
        assert.notEqual(
          legacyStarts[0].payload.subagent?.taskControl?.taskGeneration,
          legacyStarts[1].payload.subagent?.taskControl?.taskGeneration,
        );
        if (starts[0]?.type !== "task.started" || starts[1]?.type !== "task.started")
          throw new Error("Missing run starts");
        const prior = starts[0].payload.subagent?.taskControl;
        const current = starts[1].payload.subagent?.taskControl;
        assert.ok(prior);
        assert.ok(current);
        assert.notEqual(prior.taskGeneration, current.taskGeneration);
        assert.equal(
          observed.some(
            (event) => event.type === "task.completed" && event.payload.taskId === child.task_id,
          ),
          false,
        );
        const progress = observed.filter(
          (event) => event.type === "task.progress" && event.payload.taskId === child.task_id,
        );
        assert.equal(
          progress.some(
            (event) =>
              event.type === "task.progress" &&
              event.payload.summary === "Exact agent task summary",
          ),
          true,
        );
        assert.equal(
          progress.some(
            (event) =>
              event.type === "task.progress" &&
              ["Wrong parent", "Stale level", "Wrong tool", "Unknown agent"].includes(
                event.payload.summary ?? event.payload.description ?? "",
              ),
          ),
          false,
        );
        assert.equal(
          progress.every(
            (event) =>
              event.type === "task.progress" && event.payload.subagent?.historyId === undefined,
          ),
          true,
        );
        assert.equal((yield* adapter.listSessions())[0]?.status, "running");
        const control = {
          threadId: THREAD_ID,
          turnId: turn.turnId,
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          runtimeId: session.subagentRuntimeId!,
          taskId: child.task_id,
          action: "stop" as const,
        };
        assert.equal(
          (yield* adapter.controlTask!({ ...control, taskGeneration: prior.taskGeneration }).pipe(
            Effect.result,
          ))._tag,
          "Failure",
        );
        assert.deepEqual(
          yield* adapter.controlTask!({ ...control, taskGeneration: current.taskGeneration }),
          { status: "accepted" },
        );
        assert.deepEqual(harness.query.stopTaskCalls, [child.task_id]);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect.each([{ terminal: false }, { terminal: true }])(
    "revokes task controls on a newer run level and waits for an exact start to renew them (terminal: $terminal)",
    ({ terminal }) => {
      const harness = makeHarness({
        nativeVersion: "2.1.295",
        environment: {},
        newQueryPerSession: true,
      });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          runtimeMode: "approval-required",
        });
        const turn = yield* adapter.sendTurn({ threadId: THREAD_ID, input: "work" });
        emitWorkflowFixtureSystemMessage(harness.query, "background_tasks_changed", { tasks: [] }); // pre-init
        emitWorkflowFixtureInit(harness.query, "2.1.295");
        const task = {
          task_id: "level-first-task",
          task_type: "local_agent",
          tool_use_id: "level-first-tool",
          description: "Level-first task",
        };
        const firstFiber = yield* adapter.streamEvents.pipe(
          Stream.filter((event) => event.type === "task.started"),
          Stream.runHead,
          Effect.forkChild,
        );
        // Legacy first observation has no run id. The first later explicit run
        // must also rotate this receipt rather than borrowing its old authority.
        emitWorkflowFixtureSystemMessage(harness.query, "task_started", task);
        const first = yield* Fiber.join(firstFiber);
        if (first._tag !== "Some" || first.value.type !== "task.started")
          throw new Error("Missing initial start");
        const firstControl = first.value.payload.subagent?.taskControl;
        assert.ok(firstControl);
        const control = {
          threadId: THREAD_ID,
          turnId: turn.turnId,
          runtimeId: session.subagentRuntimeId!,
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          taskId: task.task_id,
          taskGeneration: firstControl.taskGeneration,
          action: "stop" as const,
        };
        const priorLevelFiber = yield* adapter.streamEvents.pipe(
          Stream.filter(
            (event) => event.type === "task.progress" && event.payload.taskId === task.task_id,
          ),
          Stream.runHead,
          Effect.forkChild,
        );
        emitWorkflowFixtureSystemMessage(harness.query, "background_tasks_changed", {
          tasks: [task],
        });
        const priorLevel = yield* Fiber.join(priorLevelFiber);
        if (priorLevel._tag !== "Some" || priorLevel.value.type !== "task.progress")
          throw new Error("Missing prior level");
        assert.equal(
          priorLevel.value.payload.subagent?.taskControl?.taskGeneration,
          firstControl.taskGeneration,
        );
        if (terminal) {
          const ended = yield* adapter.streamEvents.pipe(
            Stream.filter(
              (event) => event.type === "task.completed" && event.payload.taskId === task.task_id,
            ),
            Stream.runHead,
            Effect.forkChild,
          );
          emitWorkflowFixtureSystemMessage(harness.query, "task_notification", {
            ...task,
            status: "completed",
            summary: "Original task complete",
            output_file: "",
          });
          const oldTerminal = yield* Fiber.join(ended);
          assert.equal(oldTerminal._tag, "Some");
        }
        const levelFiber = yield* adapter.streamEvents.pipe(
          Stream.filter(
            (event) => event.type === "task.progress" && event.payload.taskId === task.task_id,
          ),
          Stream.runHead,
          Effect.forkChild,
        );
        emitWorkflowFixtureSystemMessage(harness.query, "background_tasks_changed", {
          tasks: [{ ...task, run_id: "002" }],
        });
        const level = yield* Fiber.join(levelFiber);
        if (level._tag !== "Some" || level.value.type !== "task.progress")
          throw new Error("Missing new level");
        assert.equal(level.value.payload.subagent?.taskControl, undefined);
        assert.equal((yield* adapter.controlTask!(control).pipe(Effect.result))._tag, "Failure");
        assert.equal(
          (yield* adapter.controlTask!({ ...control, action: "background" }).pipe(Effect.result))
            ._tag,
          "Failure",
        );
        assert.deepEqual(harness.query.stopTaskCalls, []);
        assert.deepEqual(harness.query.backgroundTaskCalls, []);
        const events: ProviderRuntimeEvent[] = [];
        const started = yield* Deferred.make<void>();
        const eventsFiber = yield* adapter.streamEvents.pipe(
          Stream.runForEach((event) =>
            Effect.gen(function* () {
              events.push(event);
              if (
                event.type === "task.started" &&
                event.payload.taskId === task.task_id &&
                event.payload.description === "Qualified renewed task"
              )
                yield* Deferred.succeed(started, undefined);
            }),
          ),
          Effect.forkChild,
        );
        for (const fields of [
          { tasks: [], session_id: "foreign-session" },
          { tasks: [{ ...task, run_id: "001" }] },
          { tasks: [{ ...task }] },
        ])
          emitWorkflowFixtureSystemMessage(harness.query, "background_tasks_changed", fields);
        emitWorkflowFixtureSystemMessage(harness.query, "background_tasks_changed", {
          tasks: [{ ...task, run_id: "002" }],
        });
        emitWorkflowFixtureSystemMessage(harness.query, "background_tasks_changed", {
          tasks: [{ ...task, run_id: "003" }],
        });
        emitWorkflowFixtureSystemMessage(harness.query, "task_started", {
          ...task,
          run_id: "001",
          description: "Old start",
        });
        emitWorkflowFixtureSystemMessage(harness.query, "task_started", {
          ...task,
          run_id: "002",
          description: "Old start",
        });
        emitWorkflowFixtureSystemMessage(harness.query, "task_notification", {
          ...task,
          run_id: "001",
          status: "completed",
          summary: "Old result",
          output_file: "",
        });
        emitWorkflowFixtureSystemMessage(harness.query, "task_started", {
          ...task,
          run_id: "003",
          description: "Qualified renewed task",
        });
        yield* Deferred.await(started);
        const renewed = events.find(
          (event) => event.type === "task.started" && event.payload.taskId === task.task_id,
        );
        if (renewed?.type !== "task.started") throw new Error("Missing renewed start");
        const nextControl = renewed.payload.subagent?.taskControl;
        assert.ok(nextControl);
        assert.notEqual(nextControl.taskGeneration, firstControl.taskGeneration);
        assert.equal(
          events.some(
            (event) =>
              event.type === "task.completed" ||
              (event.type === "task.progress" && event.payload.visibility === "ambient"),
          ),
          false,
        );
        assert.equal(events.filter((event) => event.type === "task.started").length, 1);
        assert.equal((yield* adapter.controlTask!(control).pipe(Effect.result))._tag, "Failure");
        assert.deepEqual(
          yield* adapter.controlTask!({ ...control, taskGeneration: nextControl.taskGeneration }),
          { status: "accepted" },
        );
        assert.deepEqual(harness.query.stopTaskCalls, [task.task_id]);
        // Replacement query/session authority cannot be borrowed by an old
        // session's legacy empty level; the old process is never relaunched.
        // This adapter exposes one queue, not a broadcast stream. Retire the
        // prior collector before the replacement's exact event barriers.
        yield* Fiber.interrupt(eventsFiber);
        yield* adapter.stopSession(THREAD_ID);
        yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "approval-required" });
        yield* adapter.sendTurn({ threadId: THREAD_ID, input: "replacement work" });
        assert.equal(harness.createInputs.length, 2);
        const nextQuery = harness.queries[1]!;
        const initialized = yield* adapter.streamEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "session.configured" && event.raw?.method === "claude/system/init",
          ),
          Stream.runHead,
          Effect.forkChild,
        );
        yield* TestClock.adjust(100);
        emitWorkflowFixtureInit(nextQuery, "2.1.295", "replacement-session");
        const freshInit = yield* Fiber.join(initialized);
        assert.equal(freshInit._tag, "Some");
        const replacementTask = {
          task_id: "replacement-task",
          task_type: "local_agent",
          tool_use_id: "replacement-tool",
          run_id: "001",
          description: "Replacement task",
          session_id: "replacement-session",
        };
        const replacementLevel = yield* adapter.streamEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "task.progress" && event.payload.taskId === replacementTask.task_id,
          ),
          Stream.runHead,
          Effect.forkChild,
        );
        yield* TestClock.adjust(100);
        emitWorkflowFixtureSystemMessage(nextQuery, "task_started", replacementTask);
        emitWorkflowFixtureSystemMessage(nextQuery, "background_tasks_changed", {
          tasks: [replacementTask],
          session_id: "replacement-session",
        });
        const currentLevel = yield* Fiber.join(replacementLevel);
        if (currentLevel._tag !== "Some" || currentLevel.value.type !== "task.progress")
          throw new Error("Missing replacement level");
        const replacementReceipt = currentLevel.value.payload.subagent?.taskControl;
        assert.ok(replacementReceipt);
        const replacementEvents: ProviderRuntimeEvent[] = [];
        const replacementBarrier = yield* Deferred.make<void>();
        yield* adapter.streamEvents.pipe(
          Stream.runForEach((event) =>
            Effect.gen(function* () {
              replacementEvents.push(event);
              if (event.type === "task.progress" && event.payload.summary === "Replacement barrier")
                yield* Deferred.succeed(replacementBarrier, undefined);
            }),
          ),
          Effect.forkChild,
        );
        yield* TestClock.adjust(100);
        emitWorkflowFixtureSystemMessage(nextQuery, "background_tasks_changed", {
          tasks: [],
          session_id: WORKFLOW_FIXTURE_SESSION_ID,
        });
        emitWorkflowFixtureSystemMessage(harness.query, "background_tasks_changed", { tasks: [] });
        emitWorkflowFixtureSystemMessage(nextQuery, "task_progress", {
          ...replacementTask,
          summary: "Replacement barrier",
          usage: { total_tokens: 1, tool_uses: 0, duration_ms: 1 },
        });
        yield* Deferred.await(replacementBarrier);
        assert.equal(
          replacementEvents.some(
            (event) => event.type === "task.progress" && event.payload.visibility === "ambient",
          ),
          false,
        );
        const replacementProgress = replacementEvents.find(
          (event) =>
            event.type === "task.progress" && event.payload.summary === "Replacement barrier",
        );
        if (replacementProgress?.type !== "task.progress")
          throw new Error("Missing replacement progress");
        assert.equal(
          replacementProgress.payload.subagent?.taskControl?.taskGeneration,
          replacementReceipt.taskGeneration,
        );
        assert.equal(harness.createInputs.length, 2);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect.each(["task_progress", "task_updated", "task_notification"] as const)(
    "revokes a legacy task receipt when its first run identity arrives on $0",
    (subtype) => {
      const harness = makeHarness({ nativeVersion: "2.1.295", environment: {} });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          runtimeMode: "approval-required",
        });
        const turn = yield* adapter.sendTurn({ threadId: THREAD_ID, input: "work" });
        emitWorkflowFixtureInit(harness.query, "2.1.295");
        const task = {
          task_id: "legacy-edge-task",
          task_type: "local_agent",
          tool_use_id: "legacy-edge-tool",
          description: "Legacy task",
        };
        const firstFiber = yield* adapter.streamEvents.pipe(
          Stream.filter((event) => event.type === "task.started"),
          Stream.runHead,
          Effect.forkChild,
        );
        emitWorkflowFixtureSystemMessage(harness.query, "task_started", task);
        const first = yield* Fiber.join(firstFiber);
        if (first._tag !== "Some" || first.value.type !== "task.started")
          throw new Error("Missing legacy start");
        const oldReceipt = first.value.payload.subagent?.taskControl;
        assert.ok(oldReceipt);
        const expectedType = subtype === "task_notification" ? "task.completed" : "task.progress";
        const edgeFiber = yield* adapter.streamEvents.pipe(
          Stream.filter(
            (event) => event.type === expectedType && event.payload.taskId === task.task_id,
          ),
          Stream.runHead,
          Effect.forkChild,
        );
        emitWorkflowFixtureSystemMessage(harness.query, subtype, {
          ...task,
          run_id: "001",
          summary: "Exact current edge",
          status: subtype === "task_notification" ? "completed" : "running",
          output_file: "",
          patch: { description: "Exact current edge" },
          usage: { total_tokens: 1, tool_uses: 0, duration_ms: 1 },
        });
        const edge = yield* Fiber.join(edgeFiber);
        if (
          edge._tag !== "Some" ||
          (edge.value.type !== "task.progress" && edge.value.type !== "task.completed")
        )
          throw new Error("Missing exact current edge");
        assert.equal(edge.value.payload.subagent?.taskControl, undefined);
        const control = {
          threadId: THREAD_ID,
          turnId: turn.turnId,
          runtimeId: session.subagentRuntimeId!,
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          taskId: task.task_id,
          taskGeneration: oldReceipt.taskGeneration,
          action: "stop" as const,
        };
        assert.equal((yield* adapter.controlTask!(control).pipe(Effect.result))._tag, "Failure");
        assert.deepEqual(harness.query.stopTaskCalls, []);
        const renewedFiber = yield* adapter.streamEvents.pipe(
          Stream.filter(
            (event) => event.type === "task.started" && event.payload.taskId === task.task_id,
          ),
          Stream.runHead,
          Effect.forkChild,
        );
        emitWorkflowFixtureSystemMessage(harness.query, "task_started", { ...task, run_id: "001" });
        const renewed = yield* Fiber.join(renewedFiber);
        if (renewed._tag !== "Some" || renewed.value.type !== "task.started")
          throw new Error("Missing exact renewed start");
        assert.ok(renewed.value.payload.subagent?.taskControl);
        assert.notEqual(
          renewed.value.payload.subagent.taskControl.taskGeneration,
          oldReceipt.taskGeneration,
        );
        assert.equal((yield* adapter.controlTask!(control).pipe(Effect.result))._tag, "Failure");
        assert.deepEqual(harness.query.stopTaskCalls, []);
        assert.deepEqual(
          yield* adapter.controlTask!({
            ...control,
            taskGeneration: renewed.value.payload.subagent.taskControl.taskGeneration,
          }),
          { status: "accepted" },
        );
        assert.deepEqual(harness.query.stopTaskCalls, [task.task_id]);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "settles an exact newer level run without manufacturing a missing start control receipt",
    () => {
      const harness = makeHarness({ nativeVersion: "2.1.295", environment: {} });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "approval-required" });
        yield* adapter.sendTurn({ threadId: THREAD_ID, input: "work" });
        emitWorkflowFixtureInit(harness.query, "2.1.295");
        const task = {
          task_id: "missed-start-task",
          task_type: "local_agent",
          description: "Resumed task",
        };
        const observed: ProviderRuntimeEvent[] = [];
        const done = yield* Deferred.make<void>();
        yield* adapter.streamEvents.pipe(
          Stream.runForEach((event) =>
            Effect.gen(function* () {
              observed.push(event);
              if (event.type === "task.completed" && event.payload.taskId === task.task_id)
                yield* Deferred.succeed(done, undefined);
            }),
          ),
          Effect.forkChild,
        );
        emitWorkflowFixtureSystemMessage(harness.query, "task_started", {
          ...task,
          tool_use_id: "old-task-tool",
          run_id: "001",
        });
        emitWorkflowFixtureSystemMessage(harness.query, "background_tasks_changed", {
          tasks: [{ ...task, run_id: "002" }],
        });
        emitWorkflowFixtureSystemMessage(harness.query, "task_progress", {
          ...task,
          run_id: "002",
          summary: "Current resumed progress",
          usage: { total_tokens: 1, tool_uses: 0, duration_ms: 1 },
        });
        emitWorkflowFixtureSystemMessage(harness.query, "task_notification", {
          ...task,
          run_id: "002",
          status: "completed",
          summary: "Current resumed completion",
          output_file: "",
        });
        yield* Deferred.await(done);
        const completed = observed.find((event) => event.type === "task.completed");
        if (completed?.type !== "task.completed") throw new Error("Missing exact completion");
        assert.equal(completed.payload.summary, "Current resumed completion");
        assert.equal(completed.payload.subagent?.taskControl, undefined);
        assert.equal(observed.filter((event) => event.type === "task.started").length, 1);
        const progress = observed.find(
          (event) =>
            event.type === "task.progress" && event.payload.summary === "Current resumed progress",
        );
        if (progress?.type !== "task.progress") throw new Error("Missing exact progress");
        assert.equal(progress.payload.subagent?.taskControl, undefined);
        assert.deepEqual(harness.query.stopTaskCalls, []);
        assert.deepEqual(harness.query.backgroundTaskCalls, []);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "rejects unowned and non-JSON Claude task extension authority before diagnostics",
    () => {
      const harness = makeHarness({ nativeVersion: "2.1.295", environment: {} });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "approval-required" });
        yield* adapter.sendTurn({ threadId: THREAD_ID, input: "work" });
        const observed: ProviderRuntimeEvent[] = [];
        const done = yield* Deferred.make<void>();
        yield* adapter.streamEvents.pipe(
          Stream.runForEach((event) =>
            Effect.gen(function* () {
              observed.push(event);
              if (event.type === "task.started" && event.payload.taskId === "qualified-final-task")
                yield* Deferred.succeed(done, undefined);
            }),
          ),
          Effect.forkChild,
        );
        const base = {
          type: "system",
          subtype: "task_started",
          task_type: "local_agent",
          description: "Rejected task",
          task_id: "rejected-task",
          run_id: "001",
          session_id: WORKFLOW_FIXTURE_SESSION_ID,
          uuid: "extension-rejected",
        };
        harness.query.emit(base as unknown as SDKMessage); // Pre-init is not identity authority.
        emitWorkflowFixtureInit(harness.query, "2.1.295");
        harness.query.emit({ ...base, session_id: "foreign-session" } as unknown as SDKMessage);
        harness.query.emit({
          ...base,
          parent_tool_use_id: "foreign-child-tool",
        } as unknown as SDKMessage);
        let getterCalls = 0;
        for (const key of ["run_id", "parent_task_id", "agent_id"] as const) {
          const frame = { ...base } as Record<string, unknown>;
          Object.defineProperty(frame, key, {
            enumerable: true,
            get() {
              getterCalls++;
              return "001";
            },
          });
          harness.query.emit(frame as unknown as SDKMessage);
          const inherited = { ...base } as Record<string, unknown>;
          delete inherited[key];
          Object.setPrototypeOf(inherited, { [key]: "001" });
          harness.query.emit(inherited as unknown as SDKMessage);
        }
        for (const run_id of [
          " ",
          " padded ",
          "bad\u0000run",
          "bad\u202erun",
          "x".repeat(9000),
          1,
          null,
        ])
          harness.query.emit({ ...base, run_id } as unknown as SDKMessage);
        const inheritedTask = { ...base } as Record<string, unknown>;
        delete inheritedTask.task_id;
        Object.setPrototypeOf(inheritedTask, { task_id: "rejected-task" });
        harness.query.emit(inheritedTask as unknown as SDKMessage);
        const rows: unknown[] = [];
        Object.defineProperty(rows, "0", {
          enumerable: true,
          get() {
            getterCalls++;
            return { task_id: "rejected-task", run_id: "001" };
          },
        });
        emitWorkflowFixtureSystemMessage(harness.query, "background_tasks_changed", {
          tasks: rows,
        });
        for (const key of ["constructor", "map", "slice"]) {
          const overridden = [{ task_id: "rejected-task", run_id: "001" }];
          Object.defineProperty(overridden, key, {
            get() {
              getterCalls++;
              return undefined;
            },
          });
          emitWorkflowFixtureSystemMessage(harness.query, "background_tasks_changed", {
            tasks: overridden,
          });
        }
        emitWorkflowFixtureSystemMessage(harness.query, "task_started", {
          task_id: "qualified-final-task",
          run_id: "001",
          task_type: "local_agent",
          description: "Qualified task",
          tool_use_id: "qualified-tool",
          // Unknown parents are not guessed into a query-local relationship.
          parent_task_id: "unknown-parent",
        });
        yield* Deferred.await(done);
        assert.equal(getterCalls, 0);
        assert.deepEqual(
          observed
            .filter(
              (event) =>
                event.type === "task.started" ||
                event.type === "task.progress" ||
                event.type === "task.completed",
            )
            .map((event) => event.payload.taskId),
          ["qualified-final-task"],
        );
        assert.equal((yield* adapter.listSessions())[0]?.status, "running");
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect.each([
    {
      originalRoot: "00000000-0000-4000-8000-000000000031",
      expectedRoot: "00000000-0000-4000-8000-000000000031",
    },
    { originalRoot: "synthetic", expectedRoot: undefined },
  ])(
    "retains task incarnation authority when a live background binding is restored after generic map eviction ($originalRoot)",
    ({ originalRoot, expectedRoot }) => {
      const harness = makeHarness({ nativeVersion: "2.1.287", environment: {} });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          runtimeMode: "approval-required",
        });
        const turn = yield* adapter.sendTurn({ threadId: THREAD_ID, input: "work" });
        const observed: ProviderRuntimeEvent[] = [];
        const done = yield* Deferred.make<void>();
        yield* adapter.streamEvents.pipe(
          Stream.runForEach((event) =>
            Effect.gen(function* () {
              observed.push(event);
              if (event.type === "task.progress" && event.payload.summary === "Restored exact task")
                yield* Deferred.succeed(done, undefined);
            }),
          ),
          Effect.forkChild,
        );
        const replacementRoot = "00000000-0000-4000-8000-000000000032";
        const base = {
          type: "system",
          task_id: "reused-task",
          session_id: originalRoot,
          uuid: "00000000-0000-4000-8000-000000000023",
        };
        harness.query.emit({
          ...base,
          subtype: "task_started",
          tool_use_id: "old-tool",
          task_type: "local_bash",
          description: "Old task",
        } as SDKMessage);
        harness.query.emit({
          ...base,
          subtype: "task_notification",
          tool_use_id: "old-tool",
          status: "completed",
          summary: "Old done",
          output_file: "",
        } as SDKMessage);
        harness.query.emit({
          ...base,
          subtype: "task_started",
          tool_use_id: "new-tool",
          task_type: "local_bash",
          description: "New task",
        } as SDKMessage);
        const snapshot = {
          type: "system",
          subtype: "background_tasks_changed",
          tasks: [{ task_id: "reused-task", description: "New task" }],
          session_id: originalRoot,
          uuid: "snapshot",
        } as unknown as SDKMessage;
        harness.query.emit(snapshot);
        // The same SDK query can adopt a replacement native root while an
        // older background task remains live. Generic-map eviction must not
        // make restoration borrow that replacement root's history authority.
        emitWorkflowFixtureInit(harness.query, "2.1.287", replacementRoot);
        for (let index = 0; index < 4096; index++)
          harness.query.emit({
            ...base,
            session_id: replacementRoot,
            subtype: "task_started",
            task_id: `filler-${index}`,
            tool_use_id: `filler-tool-${index}`,
            task_type: "local_bash",
            description: "Filler",
          } as SDKMessage);
        harness.query.emit({ ...snapshot, session_id: replacementRoot } as SDKMessage);
        harness.query.emit({
          ...base,
          session_id: replacementRoot,
          subtype: "task_notification",
          status: "completed",
          summary: "Ambiguous old result",
          output_file: "",
        } as SDKMessage);
        harness.query.emit({
          ...base,
          session_id: replacementRoot,
          subtype: "task_progress",
          tool_use_id: "new-tool",
          description: "New task",
          summary: "Restored exact task",
          usage: { total_tokens: 0, tool_uses: 0, duration_ms: 0 },
        } as SDKMessage);
        yield* Deferred.await(done);
        const initial = observed.findLast(
          (event) => event.type === "task.started" && event.payload.taskId === "reused-task",
        );
        const restored = observed.findLast(
          (event) => event.type === "task.progress" && event.payload.taskId === "reused-task",
        );
        if (initial?.type !== "task.started" || restored?.type !== "task.progress")
          throw new Error("Missing exact binding evidence");
        assert.equal(initial.claudeSubagentHistorySessionId, expectedRoot);
        assert.equal(restored.claudeSubagentHistorySessionId, expectedRoot);
        assert.notEqual(restored.claudeSubagentHistorySessionId, replacementRoot);
        const reference = restored.payload.individualTaskControl!;
        assert.ok(reference);
        assert.equal(
          reference.capability.taskGeneration,
          initial.payload.individualTaskControl?.capability.taskGeneration,
        );
        assert.equal(
          observed.filter(
            (event) => event.type === "task.completed" && event.payload.taskId === "reused-task",
          ).length,
          1,
        );
        assert.deepEqual(
          yield* adapter.controlTask!({
            threadId: THREAD_ID,
            turnId: turn.turnId,
            providerInstanceId: ProviderInstanceId.make("claudeAgent"),
            runtimeId: session.subagentRuntimeId!,
            taskId: reference.taskId,
            taskGeneration: reference.capability.taskGeneration,
            action: "background",
          }),
          { status: "accepted" },
        );
        assert.deepEqual(harness.query.backgroundTaskCalls, ["new-tool"]);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect("retains live background metadata across unrelated generic binding churn", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const targetTaskId = RuntimeTaskId.make("generic-churn-background-target");
      const targetEventsFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) => event.type === "task.progress" && event.payload.taskId === targetTaskId,
      ).pipe(Stream.take(2), Stream.runCollect, Effect.forkChild);
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "retain live background presentation through generic churn",
        attachments: [],
      });
      emitWorkflowFixtureInit(harness.query, "2.1.288", "generic-churn-background-session");

      harness.query.emit({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [
          {
            task_id: "generic-churn-background-target",
            description: "Original retained background description",
          },
        ],
        session_id: "generic-churn-background-session",
        uuid: "generic-churn-background-initial",
      } as unknown as SDKMessage);
      // These unrelated task starts fill the generic 4,096-entry binding map
      // and evict its oldest entry. The separate live-background map must keep
      // only the bounded metadata needed for the subsequent omission edge.
      for (let index = 0; index < 4_096; index += 1) {
        harness.query.emit({
          type: "system",
          subtype: "task_started",
          task_id: `generic-churn-task-${index}`,
          description: `Generic churn ${index}`,
          session_id: "generic-churn-background-session",
          uuid: `generic-churn-task-start-${index}`,
        } as unknown as SDKMessage);
      }
      harness.query.emit({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [],
        session_id: "generic-churn-background-session",
        uuid: "generic-churn-background-empty",
      } as unknown as SDKMessage);

      const targetEvents = Array.from(yield* Fiber.join(targetEventsFiber));
      assert.deepEqual(
        targetEvents.map((event) =>
          event.type === "task.progress"
            ? [event.payload.visibility, event.payload.description, event.turnId]
            : [undefined, undefined, event.turnId],
        ),
        [
          ["visible", "Original retained background description", turn.turnId],
          ["ambient", "Original retained background description", turn.turnId],
        ],
      );
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("restores a retained live member before a later-turn snapshot repeats it", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const targetTaskId = RuntimeTaskId.make("retained-member-turn-target");
      const targetEventsFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) => event.type === "task.progress" && event.payload.taskId === targetTaskId,
      ).pipe(Stream.take(2), Stream.runCollect, Effect.forkChild);
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      const firstTurn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "start the retained background task",
        attachments: [],
      });
      emitWorkflowFixtureInit(harness.query, "2.1.288", "retained-member-turn-session");

      const retainedTask = {
        task_id: "retained-member-turn-target",
        task_type: "local_agent",
        subagent_type: "reviewer",
        spawn_depth: 1,
        description: "Retained background reviewer",
      };
      harness.query.emit({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [retainedTask],
        session_id: "retained-member-turn-session",
        uuid: "retained-member-turn-initial",
      } as unknown as SDKMessage);
      for (let index = 0; index < 4_096; index += 1) {
        harness.query.emit({
          type: "system",
          subtype: "task_started",
          task_id: `retained-member-generic-${index}`,
          description: `Retained-member generic churn ${index}`,
          session_id: "retained-member-turn-session",
          uuid: `retained-member-generic-start-${index}`,
        } as unknown as SDKMessage);
      }

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        duration_ms: 1,
        duration_api_ms: 1,
        num_turns: 1,
        result: "Root turn completed while background work continues.",
        session_id: "retained-member-turn-session",
        uuid: "retained-member-first-turn-result",
      } as unknown as SDKMessage);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      assert.equal((yield* adapter.listSessions())[0]?.status, "ready");

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "begin an unrelated later root turn",
        attachments: [],
      });
      // The task remains present. This repeated snapshot should emit no second
      // row, and it must seed the generic binding from the retained live entry
      // before the following progress frame is attributed.
      harness.query.emit({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [retainedTask],
        session_id: "retained-member-turn-session",
        uuid: "retained-member-turn-repeated",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "task_progress",
        task_id: "retained-member-turn-target",
        description: "Retained background reviewer",
        subagent_type: "reviewer",
        summary: "Still working after the repeated snapshot.",
        usage: {
          total_tokens: 25,
          tool_uses: 1,
          duration_ms: 5_000,
        },
        session_id: "retained-member-turn-session",
        uuid: "retained-member-turn-progress",
      } as unknown as SDKMessage);

      const targetEvents = Array.from(yield* Fiber.join(targetEventsFiber));
      assert.equal(targetEvents.length, 2);
      const firstStartedAt =
        targetEvents[0]?.type === "task.progress"
          ? targetEvents[0].payload.subagent?.startedAt
          : undefined;
      assert.ok(firstStartedAt);
      assert.deepEqual(
        targetEvents.map((event) =>
          event.type === "task.progress"
            ? [
                event.payload.description,
                event.payload.summary,
                event.payload.subagent?.startedAt,
                event.turnId,
              ]
            : [undefined, undefined, undefined, event.turnId],
        ),
        [
          [
            "Retained background reviewer",
            "local_agent background task is running.",
            firstStartedAt,
            firstTurn.turnId,
          ],
          [
            "Retained background reviewer",
            "Still working after the repeated snapshot.",
            firstStartedAt,
            firstTurn.turnId,
          ],
        ],
      );
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("keeps a between-turn task owner null across a later unrelated turn", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const firstEventFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) =>
          (event.type === "task.started" || event.type === "task.progress") &&
          event.payload.taskId === RuntimeTaskId.make("between-turn-task"),
      ).pipe(Stream.take(1), Stream.runCollect, Effect.forkChild);
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      harness.query.emit({
        type: "system",
        subtype: "task_started",
        task_id: "between-turn-task",
        description: "Provider housekeeping",
        session_id: "between-turn-session",
        uuid: "between-turn-start",
      } as unknown as SDKMessage);
      const firstEvent = Array.from(yield* Fiber.join(firstEventFiber))[0];
      const secondEventFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) =>
          event.type === "task.progress" &&
          event.payload.taskId === RuntimeTaskId.make("between-turn-task"),
      ).pipe(Stream.take(1), Stream.runCollect, Effect.forkChild);
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "start an unrelated root turn",
        attachments: [],
      });
      harness.query.emit({
        type: "system",
        subtype: "task_updated",
        task_id: "between-turn-task",
        patch: { status: "running", skip_transcript: true },
        session_id: "between-turn-session",
        uuid: "between-turn-update",
      } as unknown as SDKMessage);

      const secondEvent = Array.from(yield* Fiber.join(secondEventFiber))[0];
      const events = [firstEvent, secondEvent].filter((event) => event !== undefined);
      assert.deepEqual(
        events.map((event) => [
          event.type,
          event.turnId,
          event.type === "task.started" || event.type === "task.progress"
            ? event.payload.visibility
            : undefined,
        ]),
        [
          ["task.started", undefined, "visible"],
          ["task.progress", undefined, "ambient"],
        ],
      );
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("keeps ambient visibility fail-closed after its task binding is evicted", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const targetTaskId = RuntimeTaskId.make("ambient-eviction-target");
      const targetEventsFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) =>
          (event.type === "task.started" || event.type === "task.progress") &&
          event.payload.taskId === targetTaskId,
      ).pipe(Stream.take(2), Stream.runCollect, Effect.forkChild);
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      harness.query.emit({
        type: "system",
        subtype: "task_started",
        task_id: "ambient-eviction-target",
        description: "Ambient target",
        ambient: true,
        session_id: "eviction-session",
        uuid: "eviction-target-start",
      } as unknown as SDKMessage);
      // Exceed both the binding and ambient-fallback ceilings so the original
      // identities are forgotten. Overflow changes unknown visibility to a
      // session-level fail-closed default until an explicit visible edge arrives.
      for (let index = 0; index < 4_096; index += 1) {
        harness.query.emit({
          type: "system",
          subtype: "task_started",
          task_id: `eviction-filler-${index}`,
          description: `Filler ${index}`,
          ambient: true,
          session_id: "eviction-session",
          uuid: `eviction-filler-start-${index}`,
        } as unknown as SDKMessage);
      }
      harness.query.emit({
        type: "system",
        subtype: "task_progress",
        task_id: "ambient-eviction-target",
        description: "Ambient target",
        summary: "Target remains ambient after eviction.",
        session_id: "eviction-session",
        uuid: "eviction-target-after-eviction",
      } as unknown as SDKMessage);

      const targetEvents = Array.from(yield* Fiber.join(targetEventsFiber));
      assert.equal(targetEvents.length, 2);
      assert.equal(
        targetEvents.every(
          (event) =>
            (event.type === "task.started" || event.type === "task.progress") &&
            event.payload.visibility === "ambient",
        ),
        true,
      );
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("binds Claude task, tool, and history identities without assuming equality", () => {
    const sessionId = "00000000-0000-4000-8000-000000000901";
    const taskId = "task-public-901";
    const toolUseId = "tool-parent-901";
    const historyId = "agent-history-901";
    const historyCalls: Array<{
      readonly sessionId: string;
      readonly historyId: string;
      readonly dir?: string;
    }> = [];
    const historyMessages: SessionMessage[] = [
      {
        type: "user",
        uuid: "00000000-0000-4000-8000-000000000902",
        session_id: sessionId,
        parent_tool_use_id: toolUseId,
        parent_agent_id: null,
        message: {
          role: "user",
          content: [
            { type: "text", text: "Audit the public lifecycle." },
            {
              type: "tool_result",
              tool_use_id: "private-tool",
              content: "PRIVATE TOOL RESULT",
            },
          ],
        },
      },
      {
        type: "assistant",
        uuid: "00000000-0000-4000-8000-000000000903",
        session_id: sessionId,
        parent_tool_use_id: toolUseId,
        parent_agent_id: null,
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "PRIVATE REASONING" },
            { type: "text", text: "The lifecycle audit is complete." },
            { type: "tool_use", id: "private-call", name: "Read", input: {} },
          ],
        },
      },
      {
        type: "system",
        uuid: "00000000-0000-4000-8000-000000000904",
        session_id: sessionId,
        parent_tool_use_id: toolUseId,
        parent_agent_id: null,
        message: { content: "PRIVATE SYSTEM CONTENT" },
      },
    ];
    const harness = makeHarness({
      listNativeSubagents: async (requestedSessionId, options) => {
        assert.equal(requestedSessionId, sessionId);
        assert.equal(options?.dir, "/tmp/public-project");
        return [historyId];
      },
      getNativeSubagentMessages: async (requestedSessionId, requestedHistoryId, options) => {
        historyCalls.push({
          sessionId: requestedSessionId,
          historyId: requestedHistoryId,
          ...(options?.dir ? { dir: options.dir } : {}),
        });
        return historyMessages;
      },
    });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const historyBindingFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) =>
          event.type === "task.completed" && event.payload.subagent?.historyId === historyId,
      ).pipe(Stream.take(1), Stream.runCollect, Effect.forkChild);

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        cwd: "/tmp/public-project",
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "delegate exact work",
        attachments: [],
      });
      harness.query.emit({
        type: "stream_event",
        session_id: sessionId,
        uuid: "00000000-0000-4000-8000-000000000905",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "tool_use",
            id: toolUseId,
            name: "Agent",
            input: { description: "Audit lifecycle", prompt: "Inspect exact ids" },
          },
        },
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "task_started",
        task_id: taskId,
        tool_use_id: toolUseId,
        description: "Audit lifecycle",
        subagent_type: "code-reviewer",
        task_type: "local_agent",
        spawn_depth: 1,
        session_id: sessionId,
        uuid: "00000000-0000-4000-8000-000000000906",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "user",
        session_id: sessionId,
        uuid: "00000000-0000-4000-8000-000000000907",
        parent_tool_use_id: null,
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: toolUseId,
              content: "Subagent completed.",
            },
          ],
        },
        tool_use_result: {
          status: "completed",
          agentId: historyId,
          prompt: "Inspect exact ids",
          content: [{ type: "text", text: "Subagent completed." }],
          totalToolUseCount: 1,
          totalDurationMs: 5,
          totalTokens: 10,
          usage: {},
        },
      } as unknown as SDKMessage);

      const bindingEvent = Array.from(yield* Fiber.join(historyBindingFiber))[0];
      assert.equal(bindingEvent?.type, "task.completed");
      if (bindingEvent?.type === "task.completed") {
        assert.equal(bindingEvent.payload.taskId, RuntimeTaskId.make(taskId));
        assert.equal(bindingEvent.payload.subagent?.threadId, taskId);
        assert.equal(bindingEvent.payload.subagent?.historyId, historyId);
      }
      assert.notEqual(taskId, toolUseId);
      assert.notEqual(toolUseId, historyId);

      const readSubagentDetail = adapter.readSubagentDetail;
      assert.ok(readSubagentDetail);
      const detail = yield* readSubagentDetail(THREAD_ID, taskId, {
        historyId,
        cwd: "/tmp/public-project",
      });
      assert.deepEqual(
        detail.messages.map(({ role, text }) => ({ role, text })),
        [
          { role: "user", text: "Audit the public lifecycle." },
          { role: "assistant", text: "The lifecycle audit is complete." },
        ],
      );
      assert.deepEqual(detail.gaps, []);
      assert.equal(detail.truncated, false);
      assert.deepEqual(historyCalls, [{ sessionId, historyId, dir: "/tmp/public-project" }]);
      assert.equal(encodeProviderJsonString(detail).includes("PRIVATE"), false);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("resolves a live Claude history id only by exact parent tool metadata", () => {
    const sessionId = "00000000-0000-4000-8000-000000000911";
    const taskId = "task-live-911";
    const toolUseId = "tool-live-911";
    const matchingHistoryId = "agent-live-911";
    const historyCalls: Array<{ readonly id: string; readonly limit?: number }> = [];
    const historyMessage = (id: string, parentToolUseId: string, text: string): SessionMessage => ({
      type: "assistant",
      uuid: `00000000-0000-4000-8000-${id === matchingHistoryId ? "000000000912" : "000000000913"}`,
      session_id: sessionId,
      parent_tool_use_id: parentToolUseId,
      parent_agent_id: null,
      message: { role: "assistant", content: [{ type: "text", text }] },
    });
    const harness = makeHarness({
      listNativeSubagents: async () => ["agent-unrelated-911", matchingHistoryId],
      getNativeSubagentMessages: async (_sessionId, id, options) => {
        historyCalls.push({
          id,
          ...(options?.limit !== undefined ? { limit: options.limit } : {}),
        });
        if (id === matchingHistoryId) {
          return [historyMessage(id, toolUseId, "Latest verified activity")];
        }
        return [historyMessage(id, "different-parent-tool", "Unrelated private activity")];
      },
    });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const taskStartedFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) => event.type === "task.started" && String(event.payload.taskId) === taskId,
      ).pipe(Stream.take(1), Stream.runDrain, Effect.forkChild);
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        cwd: "/tmp/live-history-project",
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({
        threadId: THREAD_ID,
        input: "delegate live history work",
        attachments: [],
      });
      harness.query.emit({
        type: "system",
        subtype: "task_started",
        task_id: taskId,
        tool_use_id: toolUseId,
        description: "Live metadata resolution",
        task_type: "local_agent",
        spawn_depth: 1,
        session_id: sessionId,
        uuid: "00000000-0000-4000-8000-000000000914",
      } as unknown as SDKMessage);
      yield* Fiber.join(taskStartedFiber);

      const readSubagentDetail = adapter.readSubagentDetail;
      assert.ok(readSubagentDetail);
      const resolvedProgressFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) =>
          event.type === "task.progress" &&
          String(event.payload.taskId) === taskId &&
          event.payload.subagent?.historyId === matchingHistoryId,
      ).pipe(Stream.take(1), Stream.runCollect, Effect.forkChild);
      const detail = yield* readSubagentDetail(THREAD_ID, taskId, {
        cwd: "/tmp/live-history-project",
      });
      assert.equal(detail.messages.at(-1)?.text, "Latest verified activity");
      const resolvedProgress = Array.from(yield* Fiber.join(resolvedProgressFiber))[0];
      assert.equal(resolvedProgress?.type, "task.progress");
      if (resolvedProgress?.type === "task.progress") {
        assert.equal(resolvedProgress.payload.subagent?.historyId, matchingHistoryId);
      }

      const forwardedProgressFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) =>
          event.type === "task.progress" && event.payload.summary === "Forwarded latest activity",
      ).pipe(Stream.take(1), Stream.runCollect, Effect.forkChild);
      harness.query.emit({
        type: "assistant",
        uuid: "00000000-0000-4000-8000-000000000915",
        session_id: sessionId,
        parent_tool_use_id: toolUseId,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Forwarded latest activity" }],
        },
      } as unknown as SDKMessage);
      const forwardedProgress = Array.from(yield* Fiber.join(forwardedProgressFiber))[0];
      assert.equal(forwardedProgress?.type, "task.progress");
      if (forwardedProgress?.type === "task.progress") {
        assert.equal(forwardedProgress.payload.subagent?.historyId, matchingHistoryId);
      }
      assert.deepEqual(historyCalls, [
        { id: "agent-unrelated-911", limit: 1 },
        { id: matchingHistoryId, limit: 1 },
        { id: matchingHistoryId },
      ]);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("reads ended Claude history only with an exact persisted history binding", () => {
    const sessionId = "00000000-0000-4000-8000-000000000921";
    const historyId = "agent-ended-921";
    let messageReadCount = 0;
    const harness = makeHarness({
      listNativeSubagents: async (_sessionId, options) => {
        assert.equal(options?.dir, "/tmp/ended-history-project");
        return [historyId];
      },
      getNativeSubagentMessages: async () => {
        messageReadCount += 1;
        return [
          {
            type: "assistant",
            uuid: "00000000-0000-4000-8000-000000000922",
            session_id: sessionId,
            parent_tool_use_id: "tool-ended-921",
            parent_agent_id: null,
            message: { role: "assistant", content: "Ended result remains available." },
          },
        ];
      },
    });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const readSubagentDetail = adapter.readSubagentDetail;
      assert.ok(readSubagentDetail);
      const detail = yield* readSubagentDetail(THREAD_ID, "task-ended-921", {
        resumeCursor: { resume: sessionId, turnCount: 1 },
        cwd: "/tmp/ended-history-project",
        historyId,
      });
      assert.equal(detail.messages[0]?.text, "Ended result remains available.");
      assert.equal(messageReadCount, 1);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "shows exact Claude tool categories without exposing native payloads or reasoning",
    () => {
      const sessionId = "00000000-0000-4000-8000-000000000981";
      const historyId = "agent-safe-activity-981";
      const tools = [
        "Bash",
        "Read",
        "Glob",
        "Grep",
        "Edit",
        "Write",
        "NotebookEdit",
        "SendMessage",
        "PRIVATE_UNKNOWN_TOOL",
        "bash",
      ];
      const historyMessages: SessionMessage[] = [
        {
          type: "assistant",
          uuid: "00000000-0000-4000-8000-000000000982",
          session_id: sessionId,
          parent_tool_use_id: "PRIVATE_PARENT_TOOL",
          parent_agent_id: null,
          message: {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "PRIVATE_REASONING" },
              { type: "text", text: "Public update remains visible" },
              ...tools.map((name, index) => ({
                type: "tool_use" as const,
                id: `PRIVATE_NATIVE_${index}`,
                name,
                input: {
                  command: "PRIVATE_COMMAND",
                  file_path: "/.ssh/PRIVATE_PATH",
                  recipient: "PRIVATE_RECIPIENT",
                  content: "PRIVATE_AGENT_MESSAGE",
                },
              })),
              // Other native tool block kinds are visible only as a generic
              // tool. A familiar name must not promote their different schema.
              {
                type: "server_tool_use",
                id: "PRIVATE_SERVER_CALL",
                name: "Read",
                input: { query: "PRIVATE_QUERY" },
              },
              {
                type: "mcp_tool_use",
                id: "PRIVATE_MCP_CALL",
                name: "SendMessage",
                server_name: "PRIVATE_SERVER",
                input: { recipient: "PRIVATE_RECIPIENT" },
              },
            ],
          },
        },
        {
          type: "user",
          uuid: "00000000-0000-4000-8000-000000000983",
          session_id: sessionId,
          parent_tool_use_id: "PRIVATE_PARENT_TOOL",
          parent_agent_id: null,
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "PRIVATE_NATIVE_0",
                content: "PRIVATE_TOOL_RESULT",
              },
            ],
          },
        },
      ];
      const harness = makeHarness({
        listNativeSubagents: async () => [historyId],
        getNativeSubagentMessages: async () => historyMessages,
      });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        assert.ok(adapter.readSubagentDetail);
        const detail = yield* adapter.readSubagentDetail(THREAD_ID, "task-safe-activity-981", {
          resumeCursor: { resume: sessionId, turnCount: 1 },
          historyId,
          cwd: process.cwd(),
        });
        assert.deepEqual(
          detail.activities,
          (
            [
              "command",
              "file_read",
              "file_read",
              "file_read",
              "file_edit",
              "file_edit",
              "file_edit",
              "agent_message",
              "tool",
              "tool",
              "tool",
              "tool",
            ] as const
          ).map((kind, index) => ({ key: `a${index.toString(36)}`, kind })),
        );
        assert.deepEqual(
          detail.messages.map(({ role, text }) => ({ role, text })),
          [{ role: "assistant", text: "Public update remains visible" }],
        );
        assert.equal(detail.activityHistoryIncomplete, undefined);
        assert.equal(encodeProviderJsonString(detail).includes("PRIVATE_"), false);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect(
    "shows admitted Claude file and command details without forwarding arbitrary tool content",
    () => {
      const sessionId = "00000000-0000-4000-8000-000000000987";
      const historyId = "agent-descriptive-activity-987";
      const cwd = process.cwd();
      // Distinct native fields prove that we project the requested operation,
      // not whichever string happens to appear first in a provider payload.
      // The harmless-looking paths in unsupported schemas must stay hidden too.
      const toolCases = [
        {
          name: "Read",
          input: {
            file_path: "apps/server/src/provider/Layers/ClaudeAdapter.ts",
            content: "PRIVATE_READ_CONTENT",
          },
          activity: {
            kind: "file_read",
            detail: "apps/server/src/provider/Layers/ClaudeAdapter.ts",
          },
        },
        {
          name: "Edit",
          input: {
            file_path: "apps/web/src/components/chat/SubagentDetailView.tsx",
            old_string: "PRIVATE_OLD_SOURCE",
            new_string: "PRIVATE_NEW_SOURCE",
          },
          activity: {
            kind: "file_edit",
            detail: "apps/web/src/components/chat/SubagentDetailView.tsx",
          },
        },
        {
          name: "Write",
          input: { file_path: "docs/subagent-activity.md", content: "PRIVATE_WRITTEN_CONTENT" },
          activity: { kind: "file_edit", detail: "docs/subagent-activity.md" },
        },
        {
          name: "NotebookEdit",
          input: {
            notebook_path: "analysis/activity.ipynb",
            file_path: "PRIVATE_WRONG_NOTEBOOK_FIELD",
            new_source: "PRIVATE_NOTEBOOK_SOURCE",
            cell_id: "PRIVATE_CELL_ID",
          },
          activity: { kind: "file_edit", detail: "analysis/activity.ipynb" },
        },
        {
          name: "Glob",
          input: {
            path: "apps/server/src/provider",
            file_path: "PRIVATE_WRONG_GLOB_FIELD",
            pattern: "PRIVATE_GLOB_PATTERN",
          },
          activity: { kind: "file_read", detail: "apps/server/src/provider" },
        },
        {
          name: "Grep",
          input: {
            path: "apps/web/src/components",
            file_path: "PRIVATE_WRONG_GREP_FIELD",
            pattern: "PRIVATE_SEARCH_PATTERN",
          },
          activity: { kind: "file_read", detail: "apps/web/src/components" },
        },
        {
          name: "Bash",
          input: { command: "git status --short", description: "PRIVATE_COMMAND_DESCRIPTION" },
          activity: { kind: "command", detail: "git status --short" },
        },
        {
          name: "Bash",
          input: { command: "corepack yarn test", env: { VALUE: "PRIVATE_ENV_VALUE" } },
          activity: { kind: "command", detail: "corepack yarn test" },
        },
        {
          name: "Bash",
          input: { command: "rg -n 'PRIVATE_COMMAND_PATTERN' apps/server/src" },
          activity: { kind: "command", detail: "rg -n [pattern hidden] apps/server/src" },
        },
        {
          name: "SendMessage",
          input: {
            recipient: "PRIVATE_RECIPIENT",
            content: "PRIVATE_AGENT_MESSAGE",
            command: "git status",
            file_path: "docs/agent-message-target.md",
          },
          activity: { kind: "agent_message" },
        },
        {
          name: "InspectWorkspace",
          input: { command: "git status", file_path: "docs/unknown-tool-target.md" },
          activity: { kind: "tool" },
        },
      ] as const;
      const historyMessages: SessionMessage[] = [
        {
          type: "assistant",
          uuid: "00000000-0000-4000-8000-000000000988",
          session_id: sessionId,
          parent_tool_use_id: "PRIVATE_PARENT_TOOL",
          parent_agent_id: null,
          message: {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "PRIVATE_REASONING" },
              { type: "text", text: "Inspected files and ran the requested checks." },
              ...toolCases.map(({ name, input }, index) => ({
                type: "tool_use",
                id: `PRIVATE_TOOL_ID_${index}`,
                name,
                input: { ...input, unrelated: { text: "PRIVATE_ARBITRARY_INPUT" } },
              })),
              {
                type: "server_tool_use",
                id: "PRIVATE_SERVER_TOOL_ID",
                name: "Read",
                input: { file_path: "docs/server-tool-target.md", content: "PRIVATE_SERVER_BODY" },
              },
              {
                type: "mcp_tool_use",
                id: "PRIVATE_MCP_TOOL_ID",
                name: "Bash",
                server_name: "PRIVATE_MCP_SERVER",
                input: { command: "git status", content: "PRIVATE_MCP_BODY" },
              },
            ],
          },
        },
        {
          type: "user",
          uuid: "00000000-0000-4000-8000-000000000989",
          session_id: sessionId,
          parent_tool_use_id: "PRIVATE_PARENT_TOOL",
          parent_agent_id: null,
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "PRIVATE_TOOL_ID_6",
                content: "PRIVATE_COMMAND_OUTPUT",
              },
            ],
          },
        },
      ];
      let historyReadCount = 0;
      const harness = makeHarness({
        listNativeSubagents: async (requestedSessionId, options) => {
          assert.equal(requestedSessionId, sessionId);
          assert.equal(options?.dir, cwd);
          return [historyId];
        },
        getNativeSubagentMessages: async (requestedSessionId, requestedHistoryId, options) => {
          assert.equal(requestedSessionId, sessionId);
          assert.equal(requestedHistoryId, historyId);
          assert.equal(options?.dir, cwd);
          historyReadCount += 1;
          return historyMessages;
        },
      });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        assert.ok(adapter.readSubagentDetail);
        const detail = yield* adapter.readSubagentDetail(THREAD_ID, "task-descriptive-987", {
          resumeCursor: { resume: sessionId, turnCount: 1 },
          historyId,
          cwd,
        });
        assert.equal(historyReadCount, 1);
        assert.deepEqual(
          detail.activities,
          [
            ...toolCases.map(({ activity }) => activity),
            { kind: "tool" as const },
            { kind: "tool" as const },
          ].map((activity, index) => ({ key: `a${index.toString(36)}`, ...activity })),
        );
        assert.deepEqual(
          detail.messages.map(({ role, text }) => ({ role, text })),
          [{ role: "assistant", text: "Inspected files and ran the requested checks." }],
        );
        assert.equal(detail.activityHistoryIncomplete, undefined);
        assert.equal(encodeProviderJsonString(detail).includes("PRIVATE_"), false);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect(
    "keeps only the most recent bounded Claude activity tail without dropping public messages",
    () => {
      const sessionId = "00000000-0000-4000-8000-000000000984";
      const historyId = "agent-activity-tail-984";
      const historyMessages: SessionMessage[] = [
        {
          type: "assistant",
          uuid: "00000000-0000-4000-8000-000000000985",
          session_id: sessionId,
          parent_tool_use_id: "PRIVATE_PARENT_TOOL",
          parent_agent_id: null,
          message: {
            role: "assistant",
            content: [
              { type: "text", text: "Public result survives the activity cutoff" },
              ...Array.from({ length: 129 }, (_, index) => ({
                type: "tool_use",
                id: `PRIVATE_NATIVE_${index}`,
                name: index === 0 ? "Bash" : "Read",
                input: { file_path: "/.ssh/PRIVATE_PATH" },
              })),
            ],
          },
        },
      ];
      const harness = makeHarness({
        listNativeSubagents: async () => [historyId],
        getNativeSubagentMessages: async () => historyMessages,
      });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        assert.ok(adapter.readSubagentDetail);
        const detail = yield* adapter.readSubagentDetail(THREAD_ID, "task-activity-tail-984", {
          resumeCursor: { resume: sessionId, turnCount: 1 },
          historyId,
          cwd: process.cwd(),
        });
        assert.equal(detail.activities?.length, 128);
        assert.deepEqual(detail.activities?.[0], { key: "a1", kind: "file_read" });
        assert.deepEqual(detail.activities?.at(-1), {
          key: `a${(128).toString(36)}`,
          kind: "file_read",
        });
        assert.equal(detail.activityHistoryIncomplete, true);
        assert.equal(detail.messages[0]?.text, "Public result survives the activity cutoff");
        assert.equal(detail.truncated, false);
        assert.equal(encodeProviderJsonString(detail).includes("PRIVATE_"), false);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect(
    "keeps an ended Claude child pinned to its persisted root when another root is live",
    () => {
      const liveSessionId = "00000000-0000-4000-8000-000000000923";
      const persistedSessionId = "00000000-0000-4000-8000-000000000924";
      const historyId = "agent-ended-root-923";
      const historyReads: Array<{
        readonly operation: "list" | "messages";
        readonly sessionId: string;
        readonly dir?: string;
      }> = [];
      const harness = makeHarness({
        listNativeSubagents: async (sessionId, options) => {
          historyReads.push({
            operation: "list",
            sessionId,
            ...(options?.dir ? { dir: options.dir } : {}),
          });
          return [historyId];
        },
        getNativeSubagentMessages: async (sessionId, requestedHistoryId, options) => {
          assert.equal(requestedHistoryId, historyId);
          historyReads.push({
            operation: "messages",
            sessionId,
            ...(options?.dir ? { dir: options.dir } : {}),
          });
          return [
            {
              type: "assistant",
              uuid: "00000000-0000-4000-8000-000000000925",
              session_id: persistedSessionId,
              parent_tool_use_id: "tool-ended-root-923",
              parent_agent_id: null,
              message: { role: "assistant", content: "Persisted-root result." },
            },
          ];
        },
      });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const liveRootStarted = yield* Stream.filter(
          adapter.streamEvents,
          (event) =>
            event.type === "thread.started" && event.payload.providerThreadId === liveSessionId,
        ).pipe(Stream.take(1), Stream.runDrain, Effect.forkChild);
        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          cwd: "/tmp/live-history-root",
          runtimeMode: "full-access",
        });
        yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "keep the replacement native root active",
          attachments: [],
        });
        harness.query.emit({
          type: "system",
          subtype: "init",
          capabilities: [],
          session_id: liveSessionId,
          uuid: "00000000-0000-4000-8000-000000000926",
        } as unknown as SDKMessage);
        yield* Fiber.join(liveRootStarted);

        const readSubagentDetail = adapter.readSubagentDetail;
        assert.ok(readSubagentDetail);
        const detail = yield* readSubagentDetail(THREAD_ID, "task-ended-root-923", {
          resumeCursor: { resume: persistedSessionId, turnCount: 1 },
          cwd: "/tmp/persisted-history-root",
          historyId,
        });

        assert.equal(detail.messages[0]?.text, "Persisted-root result.");
        assert.deepEqual(historyReads, [
          {
            operation: "list",
            sessionId: persistedSessionId,
            dir: "/tmp/persisted-history-root",
          },
          {
            operation: "messages",
            sessionId: persistedSessionId,
            dir: "/tmp/persisted-history-root",
          },
        ]);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect(
    "reads an active subagent from the configured Claude home through the official SDK store",
    () => {
      const tempRoot = mkdtempSync(path.join(os.tmpdir(), "cafe-claude-detail-home-"));
      const customHome = path.join(tempRoot, "custom-home");
      const cwd = path.join(tempRoot, "workspace");
      const sessionId = "00000000-0000-4000-8000-000000000941";
      const taskId = "task-custom-home-941";
      const toolUseId = "tool-custom-home-941";
      const historyId = "agent-custom-home-941";
      mkdirSync(cwd, { recursive: true, mode: 0o700 });
      const projectKey = encodeClaudeProjectDirectoryName(realpathSync(cwd));
      const subagentDirectory = path.join(
        customHome,
        ".claude",
        "projects",
        projectKey,
        sessionId,
        "subagents",
      );
      mkdirSync(subagentDirectory, { recursive: true, mode: 0o700 });
      writeFileSync(
        path.join(subagentDirectory, `agent-${historyId}.jsonl`),
        `${[
          {
            type: "user",
            uuid: "00000000-0000-4000-8000-000000000942",
            parentUuid: null,
            sessionId,
            timestamp: "2026-08-25T00:00:00.000Z",
            message: {
              role: "user",
              content: [{ type: "text", text: "Inspect the configured-home path." }],
            },
          },
          {
            type: "assistant",
            uuid: "00000000-0000-4000-8000-000000000943",
            parentUuid: "00000000-0000-4000-8000-000000000942",
            sessionId,
            timestamp: "2026-08-25T00:00:01.000Z",
            message: {
              role: "assistant",
              content: [
                { type: "thinking", thinking: "PRIVATE CUSTOM-HOME REASONING" },
                { type: "text", text: "Configured-home history is live." },
              ],
            },
          },
        ]
          .map((entry) => JSON.stringify(entry))
          .join("\n")}\n`,
        { encoding: "utf8", mode: 0o600 },
      );
      writeFileSync(
        path.join(subagentDirectory, `agent-${historyId}.meta.json`),
        JSON.stringify({
          // Keep this deliberately different from taskId/historyId. The
          // official SDK projects it onto SessionMessage.parent_tool_use_id,
          // which is the only active discovery relationship Cafe accepts.
          toolUseId,
          type: "attacker-controlled-discriminator",
        }),
        { encoding: "utf8", mode: 0o600 },
      );

      const harness = makeHarness({
        cwd,
        claudeConfig: { homePath: customHome },
        // Explicitly mask any developer-machine CLAUDE_CONFIG_DIR. The read
        // must follow this adapter instance's configured home, never ambient
        // process-global Claude state.
        environment: { ...process.env, CLAUDE_CONFIG_DIR: undefined },
      });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const taskStartedFiber = yield* Stream.filter(
          adapter.streamEvents,
          (event) => event.type === "task.started" && String(event.payload.taskId) === taskId,
        ).pipe(Stream.take(1), Stream.runDrain, Effect.forkChild);
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          cwd,
          runtimeMode: "full-access",
        });
        harness.query.emit({
          type: "system",
          subtype: "task_started",
          task_id: taskId,
          tool_use_id: toolUseId,
          description: "Configured-home SDK history",
          task_type: "local_agent",
          spawn_depth: 1,
          session_id: sessionId,
          uuid: "00000000-0000-4000-8000-000000000944",
        } as unknown as SDKMessage);
        yield* Fiber.join(taskStartedFiber);

        const readSubagentDetail = adapter.readSubagentDetail;
        assert.ok(readSubagentDetail);
        const activeSession = (yield* adapter.listSessions()).find(
          (session) => session.threadId === THREAD_ID,
        );
        // History has a native root as soon as SDK init/task metadata arrives.
        // That is not permission to resume an unfinished first root turn.
        assert.equal(activeSession?.resumeCursor, undefined);
        assert.deepEqual(activeSession?.subagentHistoryResumeCursor, { resume: sessionId });
        // An incomplete persisted root is not a wildcard for this live query.
        // It must remain refused even though the exact transcript exists.
        const incompleteRoot = yield* readSubagentDetail(THREAD_ID, taskId, {
          resumeCursor: null,
          cwd,
        }).pipe(Effect.result);
        assert.equal(incompleteRoot._tag, "Failure");
        if (incompleteRoot._tag === "Failure") {
          assert.equal(incompleteRoot.failure._tag, "ProviderSubagentDetailReadError");
          if (incompleteRoot.failure._tag === "ProviderSubagentDetailReadError") {
            assert.equal(incompleteRoot.failure.reason, "session-unavailable");
          }
        }
        const detail = yield* readSubagentDetail(THREAD_ID, taskId, {
          resumeCursor: activeSession?.subagentHistoryResumeCursor,
          cwd,
        });
        assert.deepEqual(
          detail.messages.map(({ role, text }) => ({ role, text })),
          [
            { role: "user", text: "Inspect the configured-home path." },
            { role: "assistant", text: "Configured-home history is live." },
          ],
        );
        assert.equal(encodeProviderJsonString(detail).includes("PRIVATE"), false);
        const replacementRootId = "00000000-0000-4000-8000-000000000945";
        const replacementStarted = yield* Stream.filter(
          adapter.streamEvents,
          (event) =>
            event.type === "thread.started" && event.payload.providerThreadId === replacementRootId,
        ).pipe(Stream.take(1), Stream.runDrain, Effect.forkChild);
        harness.query.emit({
          type: "system",
          subtype: "init",
          session_id: replacementRootId,
          capabilities: [],
          uuid: "00000000-0000-4000-8000-000000000946",
        } as unknown as SDKMessage);
        yield* Fiber.join(replacementStarted);
        const progressEvents: ProviderRuntimeEvent[] = [];
        const delayedProgress = yield* Stream.filter(
          adapter.streamEvents,
          (event) => event.type === "task.progress" && String(event.payload.taskId) === taskId,
        ).pipe(
          Stream.tap((event) => Effect.sync(() => progressEvents.push(event))),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkChild,
        );
        harness.query.emit({
          type: "system",
          subtype: "task_progress",
          task_id: taskId,
          tool_use_id: toolUseId,
          description: "Still the original task",
          session_id: replacementRootId,
          uuid: "00000000-0000-4000-8000-000000000947",
        } as unknown as SDKMessage);
        yield* Fiber.join(delayedProgress);
        // The query generation is unchanged, but the task still owns its old
        // native root. Its delayed event must not authorize the replacement.
        const oldProgress = progressEvents[0];
        assert.equal(oldProgress?.type, "task.progress");
        assert.equal(
          oldProgress?.type === "task.progress"
            ? oldProgress.claudeSubagentHistorySessionId
            : undefined,
          sessionId,
        );
        const replacement = (yield* adapter.listSessions()).find(
          (session) => session.threadId === THREAD_ID,
        );
        assert.deepEqual(replacement?.subagentHistoryResumeCursor, { resume: replacementRootId });
        const wrongRoot = yield* readSubagentDetail(THREAD_ID, taskId, {
          resumeCursor: replacement?.subagentHistoryResumeCursor,
          cwd,
          historyId,
        }).pipe(Effect.result);
        assert.equal(wrongRoot._tag, "Failure");
        if (
          wrongRoot._tag === "Failure" &&
          wrongRoot.failure._tag === "ProviderSubagentDetailReadError"
        ) {
          assert.equal(wrongRoot.failure.reason, "child-identity-mismatch");
        }
        const original = yield* readSubagentDetail(THREAD_ID, taskId, {
          resumeCursor: { resume: sessionId },
          cwd,
          historyId,
        });
        assert.deepEqual(original.messages, detail.messages);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            rmSync(tempRoot, { recursive: true, force: true });
          }),
        ),
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("rejects a symlinked Claude history session before reading its transcript", () => {
    const tempRoot = mkdtempSync(path.join(os.tmpdir(), "cafe-claude-detail-symlink-"));
    const customHome = path.join(tempRoot, "custom-home");
    const cwd = path.join(tempRoot, "workspace");
    const sessionId = "00000000-0000-4000-8000-000000000951";
    const historyId = "agent-symlink-951";
    mkdirSync(cwd, { recursive: true, mode: 0o700 });
    const projectKey = encodeClaudeProjectDirectoryName(realpathSync(cwd));
    const projectDirectory = path.join(customHome, ".claude", "projects", projectKey);
    const decoySession = path.join(tempRoot, "decoy-session");
    const decoySubagents = path.join(decoySession, "subagents");
    mkdirSync(projectDirectory, { recursive: true, mode: 0o700 });
    mkdirSync(decoySubagents, { recursive: true, mode: 0o700 });
    writeFileSync(
      path.join(decoySubagents, `agent-${historyId}.jsonl`),
      `${JSON.stringify({
        type: "assistant",
        uuid: "00000000-0000-4000-8000-000000000952",
        parentUuid: null,
        sessionId,
        message: { role: "assistant", content: "PRIVATE SYMLINK TARGET" },
      })}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
    try {
      symlinkSync(
        decoySession,
        path.join(projectDirectory, sessionId),
        process.platform === "win32" ? "junction" : "dir",
      );
    } catch (cause) {
      if (
        process.platform === "win32" &&
        cause instanceof Error &&
        "code" in cause &&
        cause.code === "EPERM"
      ) {
        rmSync(tempRoot, { recursive: true, force: true });
        return Effect.void;
      }
      throw cause;
    }

    const harness = makeHarness({
      cwd,
      claudeConfig: { homePath: customHome },
      environment: { ...process.env, CLAUDE_CONFIG_DIR: undefined },
    });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const readSubagentDetail = adapter.readSubagentDetail;
      assert.ok(readSubagentDetail);
      const result = yield* readSubagentDetail(THREAD_ID, "task-symlink-951", {
        resumeCursor: { resume: sessionId, turnCount: 1 },
        cwd,
        historyId,
      }).pipe(Effect.result);
      assert.equal(result._tag, "Failure");
      if (result._tag === "Failure") {
        assert.equal(result.failure._tag, "ProviderSubagentDetailReadError");
        if (result.failure._tag === "ProviderSubagentDetailReadError") {
          assert.equal(result.failure.reason, "provider-request-failed");
        }
        assert.equal(
          encodeProviderJsonString(result.failure).includes("PRIVATE SYMLINK TARGET"),
          false,
        );
      }
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          rmSync(tempRoot, { recursive: true, force: true });
        }),
      ),
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("rejects mismatched or unsafe Claude history ids before reading content", () => {
    let messageReadCount = 0;
    const harness = makeHarness({
      listNativeSubagents: async () => ["agent-authorized-931"],
      getNativeSubagentMessages: async () => {
        messageReadCount += 1;
        return [];
      },
    });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const readSubagentDetail = adapter.readSubagentDetail;
      assert.ok(readSubagentDetail);
      const mismatched = yield* readSubagentDetail(THREAD_ID, "task-ended-931", {
        resumeCursor: {
          resume: "00000000-0000-4000-8000-000000000931",
          turnCount: 1,
        },
        cwd: "/tmp/mismatched-history-project",
        historyId: "agent-attacker-931",
      }).pipe(Effect.result);
      assert.equal(mismatched._tag, "Failure");
      if (mismatched._tag === "Failure") {
        assert.equal(mismatched.failure._tag, "ProviderSubagentDetailReadError");
        if (mismatched.failure._tag === "ProviderSubagentDetailReadError") {
          assert.equal(mismatched.failure.reason, "child-identity-mismatch");
          assert.equal("stack" in mismatched.failure, false);
        }
      }

      const unsafe = yield* readSubagentDetail(THREAD_ID, "task-ended-931", {
        resumeCursor: {
          resume: "00000000-0000-4000-8000-000000000931",
          turnCount: 1,
        },
        cwd: "/tmp/mismatched-history-project",
        historyId: "../private-agent",
      }).pipe(Effect.result);
      assert.equal(unsafe._tag, "Failure");
      if (unsafe._tag === "Failure" && unsafe.failure._tag === "ProviderSubagentDetailReadError") {
        assert.equal(unsafe.failure.reason, "invalid-request");
      }
      assert.equal(messageReadCount, 0);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("refuses padded opaque Claude history keys before native history I/O", () => {
    let listCount = 0;
    let messageCount = 0;
    const harness = makeHarness({
      listNativeSubagents: async () => {
        listCount += 1;
        return ["agent-authorized-exact"];
      },
      getNativeSubagentMessages: async () => {
        messageCount += 1;
        return [];
      },
    });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      assert.ok(adapter.readSubagentDetail);
      for (const historyId of [" agent-authorized-exact", "agent-authorized-exact "]) {
        const result = yield* adapter
          .readSubagentDetail(THREAD_ID, "task-ended-exact", {
            resumeCursor: { resume: "00000000-0000-4000-8000-000000000931", turnCount: 1 },
            cwd: "/synthetic/exact-history-project",
            historyId,
          })
          .pipe(Effect.result);
        assert.equal(result._tag, "Failure");
        if (
          result._tag === "Failure" &&
          result.failure._tag === "ProviderSubagentDetailReadError"
        ) {
          assert.equal(result.failure.reason, "invalid-request");
        }
      }
      assert.equal(listCount, 0);
      assert.equal(messageCount, 0);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "cryptographically bounds hostile Claude task and tool identities across the full lifecycle",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const taskEventsFiber = yield* Stream.filter(
          adapter.streamEvents,
          (event) =>
            event.type === "task.started" ||
            event.type === "task.progress" ||
            event.type === "task.completed",
        ).pipe(Stream.take(9), Stream.runCollect, Effect.forkChild);

        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
        });
        yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "delegate hostile identity checks",
          attachments: [],
        });

        // Both pairs share substantially more than the 512-byte retention
        // limit. Their only differences live at the tail, so a truncation-based
        // implementation would merge the task lifecycles and tool aliases.
        const sharedTaskPrefix = `task-${"shared-provider-prefix-".repeat(32)}`;
        const firstRawTaskId = `${sharedTaskPrefix}first-tail`;
        const secondRawTaskId = `${sharedTaskPrefix}second-tail`;
        const sharedToolPrefix = `tool-${"shared-provider-prefix-".repeat(32)}`;
        const firstRawToolUseId = `${sharedToolPrefix}first-tail`;
        const secondRawToolUseId = `${sharedToolPrefix}second-tail`;
        assert.ok(Buffer.byteLength(sharedTaskPrefix, "utf8") > 512);
        assert.ok(Buffer.byteLength(sharedToolPrefix, "utf8") > 512);

        harness.query.emit({
          type: "system",
          subtype: "task_started",
          task_id: firstRawTaskId,
          tool_use_id: firstRawToolUseId,
          description: "Audit the first oversized identity",
          subagent_type: "identity-auditor",
          task_type: "local_agent",
          prompt: "Track the first hostile lifecycle without confusing it with its sibling.",
          spawn_depth: 1,
          session_id: "sdk-session-bounded-identities",
          uuid: "bounded-first-started",
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "system",
          subtype: "task_started",
          task_id: secondRawTaskId,
          tool_use_id: secondRawToolUseId,
          description: "Audit the second oversized identity",
          subagent_type: "identity-auditor",
          task_type: "local_agent",
          prompt: "Track the second hostile lifecycle independently.",
          spawn_depth: 1,
          session_id: "sdk-session-bounded-identities",
          uuid: "bounded-second-started",
        } as unknown as SDKMessage);

        // Nested assistant frames carry only parent_tool_use_id. This proves
        // the bounded tool-use map still resolves the first task after another
        // hostile id with the same long prefix has been registered.
        harness.query.emit({
          type: "assistant",
          parent_tool_use_id: firstRawToolUseId,
          subagent_type: "identity-auditor",
          task_description: "Audit the first oversized identity",
          session_id: "sdk-session-bounded-identities",
          uuid: "bounded-first-nested-progress",
          message: {
            id: "bounded-first-nested-message",
            role: "assistant",
            content: [{ type: "text", text: "The first oversized identity remains isolated." }],
            usage: {
              input_tokens: 100,
              output_tokens: 20,
            },
          },
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "system",
          subtype: "task_progress",
          task_id: firstRawTaskId,
          tool_use_id: firstRawToolUseId,
          description: "Audit the first oversized identity",
          summary: "Checking the task-id binding map.",
          session_id: "sdk-session-bounded-identities",
          uuid: "bounded-first-progress",
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "system",
          subtype: "task_updated",
          task_id: firstRawTaskId,
          patch: { status: "paused" },
          session_id: "sdk-session-bounded-identities",
          uuid: "bounded-first-updated",
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "system",
          subtype: "task_notification",
          task_id: secondRawTaskId,
          tool_use_id: secondRawToolUseId,
          status: "failed",
          summary: "The second lifecycle ended independently.",
          output_file: "/tmp/bounded-second-output",
          session_id: "sdk-session-bounded-identities",
          uuid: "bounded-second-completed",
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "system",
          subtype: "task_notification",
          task_id: firstRawTaskId,
          tool_use_id: firstRawToolUseId,
          status: "completed",
          summary: "The first lifecycle completed.",
          output_file: "/tmp/bounded-first-output",
          session_id: "sdk-session-bounded-identities",
          uuid: "bounded-first-completed",
        } as unknown as SDKMessage);

        // Ordinary provider ids retain their exact public identity rather than
        // paying the readability cost of an unnecessary digest.
        harness.query.emit({
          type: "system",
          subtype: "task_started",
          task_id: "ordinary-task-id",
          tool_use_id: "ordinary-tool-use-id",
          description: "Audit an ordinary identity",
          subagent_type: "identity-auditor",
          task_type: "local_agent",
          session_id: "sdk-session-bounded-identities",
          uuid: "ordinary-task-started",
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "system",
          subtype: "task_notification",
          task_id: "ordinary-task-id",
          tool_use_id: "ordinary-tool-use-id",
          status: "completed",
          summary: "The ordinary lifecycle completed.",
          output_file: "/tmp/ordinary-task-output",
          session_id: "sdk-session-bounded-identities",
          uuid: "ordinary-task-completed",
        } as unknown as SDKMessage);

        const taskEvents = Array.from(yield* Fiber.join(taskEventsFiber));
        const firstStarted = taskEvents.find(
          (event) =>
            event.type === "task.started" &&
            event.payload.description === "Audit the first oversized identity",
        );
        const secondStarted = taskEvents.find(
          (event) =>
            event.type === "task.started" &&
            event.payload.description === "Audit the second oversized identity",
        );
        assert.equal(firstStarted?.type, "task.started");
        assert.equal(secondStarted?.type, "task.started");
        if (firstStarted?.type !== "task.started" || secondStarted?.type !== "task.started") {
          return;
        }

        const firstCanonicalTaskId = String(firstStarted.payload.taskId);
        const secondCanonicalTaskId = String(secondStarted.payload.taskId);
        assert.match(firstCanonicalTaskId, /^claude-task-sha256:[0-9a-f]{64}$/u);
        assert.match(secondCanonicalTaskId, /^claude-task-sha256:[0-9a-f]{64}$/u);
        assert.notEqual(firstCanonicalTaskId, firstRawTaskId);
        assert.notEqual(secondCanonicalTaskId, secondRawTaskId);
        assert.notEqual(firstCanonicalTaskId, secondCanonicalTaskId);

        const firstLifecycle = taskEvents.filter(
          (event) => String(event.payload.taskId) === firstCanonicalTaskId,
        );
        assert.equal(firstLifecycle.length, 5);
        assert.deepEqual(
          firstLifecycle.map((event) => event.payload.subagent?.status),
          ["active", "active", "active", "waiting", "completed"],
        );
        assert.equal(
          firstLifecycle.every(
            (event) => event.payload.subagent?.threadId === firstCanonicalTaskId,
          ),
          true,
        );
        const nestedProgress = firstLifecycle.find(
          (event) =>
            event.type === "task.progress" &&
            event.payload.summary === "The first oversized identity remains isolated.",
        );
        assert.equal(nestedProgress?.type, "task.progress");

        const secondLifecycle = taskEvents.filter(
          (event) => String(event.payload.taskId) === secondCanonicalTaskId,
        );
        assert.equal(secondLifecycle.length, 2);
        assert.deepEqual(
          secondLifecycle.map((event) => event.payload.subagent?.status),
          ["active", "failed"],
        );
        assert.equal(
          secondLifecycle.every(
            (event) => event.payload.subagent?.threadId === secondCanonicalTaskId,
          ),
          true,
        );

        const ordinaryLifecycle = taskEvents.filter(
          (event) => event.payload.taskId === RuntimeTaskId.make("ordinary-task-id"),
        );
        assert.equal(ordinaryLifecycle.length, 2);
        assert.equal(
          ordinaryLifecycle.every(
            (event) => event.payload.subagent?.threadId === "ordinary-task-id",
          ),
          true,
        );
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("emits ambient visibility while keeping skip_transcript task details hidden", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const context = yield* Effect.context<never>();
      const runFork = Effect.runForkWith(context);
      const adapter = yield* ClaudeAdapter;
      const runtimeEvents: Array<ProviderRuntimeEvent> = [];
      const runtimeEventsFiber = runFork(
        Stream.runForEach(adapter.streamEvents, (event) =>
          Effect.sync(() => {
            runtimeEvents.push(event);
          }),
        ),
      );

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      yield* Effect.yieldNow;
      runtimeEvents.length = 0;

      harness.query.emit({
        type: "system",
        subtype: "task_started",
        task_id: "task-ambient-1",
        tool_use_id: "tool-ambient-1",
        description: "Refreshing ambient account metadata",
        task_type: "housekeeping",
        skip_transcript: true,
        session_id: "sdk-session-ambient-task",
        uuid: "task-ambient-started",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "task_progress",
        task_id: "task-ambient-1",
        tool_use_id: "tool-ambient-1",
        description: "Refreshing ambient account metadata",
        usage: {
          total_tokens: 12,
          tool_uses: 1,
          duration_ms: 50,
        },
        session_id: "sdk-session-ambient-task",
        uuid: "task-ambient-progress",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "assistant",
        parent_tool_use_id: "tool-ambient-1",
        session_id: "sdk-session-ambient-task",
        uuid: "task-ambient-assistant",
        message: {
          id: "task-ambient-assistant-message",
          role: "assistant",
          content: [{ type: "text", text: "Ambient task details must stay hidden." }],
          usage: {
            input_tokens: 12,
            output_tokens: 6,
          },
        },
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "task_notification",
        task_id: "task-ambient-1",
        tool_use_id: "tool-ambient-1",
        status: "completed",
        output_file: "/tmp/ambient-output",
        summary: "Ambient refresh complete",
        session_id: "sdk-session-ambient-task",
        uuid: "task-ambient-completed",
      } as unknown as SDKMessage);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      const taskEvents = runtimeEvents.filter(
        (event) =>
          event.type === "task.started" ||
          event.type === "task.progress" ||
          event.type === "task.completed",
      );
      assert.equal(taskEvents.length, 3);
      assert.equal(
        taskEvents.every((event) => event.payload.visibility === "ambient"),
        true,
      );
      assert.equal(
        runtimeEvents.some((event) => event.type === "turn.started"),
        false,
      );
      assert.equal(
        runtimeEvents.some((event) => event.type === "runtime.warning"),
        false,
      );
      assert.equal(
        runtimeEvents.some((event) => event.type === "content.delta"),
        false,
      );
      runtimeEventsFiber.interruptUnsafe();
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "retains exact root and child tool owners through input, detached native tasks and replacement",
    () => {
      const harness = makeHarness({ nativeVersion: "2.1.295", environment: {} });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const observed: ProviderRuntimeEvent[] = [];
        const done = yield* Deferred.make<void>();
        yield* adapter.streamEvents.pipe(
          Stream.runForEach((event) =>
            Effect.gen(function* () {
              observed.push(event);
              if (event.type === "item.completed" && event.itemId === "owner-finalized-root-tool")
                yield* Deferred.succeed(done, undefined);
            }),
          ),
          Effect.forkChild,
        );
        yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "full-access" });
        yield* adapter.sendTurn({ threadId: THREAD_ID, input: "inspect exact tool sources" });
        emitWorkflowFixtureInit(harness.query, "2.1.295");
        const child = {
          task_id: "owner-child-task",
          tool_use_id: "owner-child-parent-tool",
          run_id: "001",
          task_type: "local_agent",
          description: "Source child",
        };
        emitWorkflowFixtureSystemMessage(harness.query, "task_started", child);
        const start = (id: string, index: number, fields: Record<string, unknown> = {}) =>
          harness.query.emit({
            type: "stream_event",
            session_id: WORKFLOW_FIXTURE_SESSION_ID,
            parent_tool_use_id: null,
            uuid: `owner-start-${id}`,
            ...fields,
            event: {
              type: "content_block_start",
              index,
              content_block: { type: "tool_use", id, name: "WebFetch", input: {} },
            },
          } as unknown as SDKMessage);
        const result = (id: string, fields: Record<string, unknown> = {}) =>
          harness.query.emit({
            type: "user",
            session_id: WORKFLOW_FIXTURE_SESSION_ID,
            parent_tool_use_id: null,
            uuid: `owner-result-${id}`,
            ...fields,
            message: {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: id, content: "Synthetic result" }],
            },
          } as unknown as SDKMessage);
        start("owner-root-tool", 0);
        start("owner-child-tool", 0, { parent_tool_use_id: child.tool_use_id });
        // The SDK's own alias is explicit source metadata. It must resolve to
        // this current task/tool incarnation, not a transcript id or root.
        start("owner-alias-tool", 1, { agent_id: child.task_id });
        result("owner-root-tool");
        result("owner-alias-tool", { agent_id: child.task_id });
        const native = {
          task_id: "owner-native-background-task",
          tool_use_id: "owner-child-tool",
          run_id: "001",
          task_type: "local_bash",
          description: "Child-owned lookup",
        };
        // The system report is root-shaped. Only the exact already-captured
        // child call may supply its ordinary native task's owner.
        emitWorkflowFixtureSystemMessage(harness.query, "task_started", native);
        emitWorkflowFixtureSystemMessage(harness.query, "task_notification", {
          ...child,
          status: "completed",
          summary: "Source child retired",
          output_file: "",
        });
        // Input completion belongs to the original call even after the source
        // task retires. A raw input's similarly named field is not evidence.
        harness.query.emit({
          type: "stream_event",
          session_id: WORKFLOW_FIXTURE_SESSION_ID,
          parent_tool_use_id: child.tool_use_id,
          uuid: "owner-child-input",
          event: {
            type: "content_block_delta",
            index: 0,
            delta: {
              type: "input_json_delta",
              partial_json:
                '{"url":"https://fixture.invalid/","taskOwner":{"type":"child","id":"forged-input"}}',
            },
          },
        } as unknown as SDKMessage);
        result("owner-child-tool", {
          parent_tool_use_id: child.tool_use_id,
          tool_use_result: { detachedToolCall: true },
        });
        emitWorkflowFixtureSystemMessage(harness.query, "task_progress", {
          ...native,
          summary: "Actual native progress",
          usage: { total_tokens: 1, tool_uses: 1, duration_ms: 1 },
        });
        // Retirement of the source child cannot retarget a detached call's
        // first display witness or convert the task reporter into its actor.
        emitWorkflowFixtureSystemMessage(harness.query, "task_notification", {
          ...native,
          status: "completed",
          summary: "Native lookup completed",
          output_file: "",
        });
        const replacement = { ...native, run_id: "002", tool_use_id: "owner-late-root-tool" };
        emitWorkflowFixtureSystemMessage(harness.query, "task_started", replacement);
        // The same native task id's replacement has no call at creation. A
        // later real root call is not permission to backfill its missing owner.
        start("owner-late-root-tool", 2);
        emitWorkflowFixtureSystemMessage(harness.query, "task_progress", {
          ...replacement,
          summary: "Unowned replacement progress",
          usage: { total_tokens: 2, tool_uses: 1, duration_ms: 2 },
        });
        emitWorkflowFixtureSystemMessage(harness.query, "task_notification", {
          ...replacement,
          status: "completed",
          summary: "Unowned replacement completed",
          output_file: "",
        });
        result("owner-late-root-tool");
        start("owner-finalized-root-tool", 3);
        harness.query.emit(makeSuccessfulClaudeResult(WORKFLOW_FIXTURE_SESSION_ID));
        yield* Deferred.await(done);

        const itemEvents = observed.filter(isToolLifecycleFixtureEvent);
        for (const [id, count, owner] of [
          ["owner-root-tool", 3, { type: "root" }],
          ["owner-alias-tool", 3, { type: "child", id: child.task_id }],
          ["owner-child-tool", 5, { type: "child", id: child.task_id }],
          ["owner-late-root-tool", 3, { type: "root" }],
          ["owner-finalized-root-tool", 2, { type: "root" }],
        ] as const) {
          const events = itemEvents.filter((event) => event.itemId === id);
          assert.equal(events.length, count);
          for (const event of events) assert.deepEqual(event.payload.taskOwner, owner);
        }
        const nativeEvents = observed
          .filter(isWorkflowTaskFixtureEvent)
          .filter((event) => event.payload.taskId === native.task_id);
        assert.deepEqual(
          nativeEvents.map((event) => event.type),
          [
            "task.started",
            "task.progress",
            "task.completed",
            "task.started",
            "task.progress",
            "task.completed",
          ],
        );
        for (const event of nativeEvents.slice(0, 3))
          assert.deepEqual(event.payload.taskOwner, { type: "child", id: child.task_id });
        for (const event of nativeEvents.slice(3)) assert.equal(event.payload.taskOwner, undefined);
        assert.equal(harness.query.stopTaskCalls.length, 0);
        assert.equal(harness.query.backgroundTaskCalls.length, 0);
        assert.equal(harness.query.interruptCalls.length, 0);
        assert.equal(new Set(observed.map((event) => event.eventId)).size, observed.length);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "revokes old native task ownership at a held newer run level before its exact start",
    () => {
      const harness = makeHarness({ nativeVersion: "2.1.295", environment: {} });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const observed: ProviderRuntimeEvent[] = [];
        const heldLevel = yield* Deferred.make<WorkflowTaskFixtureEvent>();
        const completed = yield* Deferred.make<void>();
        const taskId = "held-owner-native-task";
        yield* adapter.streamEvents.pipe(
          Stream.runForEach((event) =>
            Effect.gen(function* () {
              observed.push(event);
              if (
                event.type === "task.progress" &&
                event.payload.taskId === taskId &&
                event.payload.description === "New run awaiting its exact start"
              )
                yield* Deferred.succeed(heldLevel, event);
              if (
                event.type === "task.completed" &&
                event.payload.taskId === taskId &&
                event.payload.summary === "Fresh unowned run completed"
              )
                yield* Deferred.succeed(completed, undefined);
            }),
          ),
          Effect.forkChild,
        );
        yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "full-access" });
        yield* adapter.sendTurn({
          threadId: THREAD_ID,
          input: "observe exact resumed task ownership",
        });
        emitWorkflowFixtureInit(harness.query, "2.1.295");
        const child = {
          task_id: "held-owner-child",
          tool_use_id: "held-owner-parent-tool",
          run_id: "001",
          task_type: "local_agent",
          description: "Original source child",
        };
        emitWorkflowFixtureSystemMessage(harness.query, "task_started", child);
        harness.query.emit({
          type: "stream_event",
          session_id: WORKFLOW_FIXTURE_SESSION_ID,
          parent_tool_use_id: child.tool_use_id,
          uuid: "held-owner-tool-start",
          event: {
            type: "content_block_start",
            index: 0,
            content_block: {
              type: "tool_use",
              id: "held-owner-original-call",
              name: "WebFetch",
              input: {},
            },
          },
        } as unknown as SDKMessage);
        const task = {
          task_id: taskId,
          tool_use_id: "held-owner-original-call",
          run_id: "001",
          task_type: "local_bash",
          description: "Original native task",
        };
        emitWorkflowFixtureSystemMessage(harness.query, "task_started", task);
        harness.query.emit({
          type: "user",
          session_id: WORKFLOW_FIXTURE_SESSION_ID,
          parent_tool_use_id: child.tool_use_id,
          uuid: "held-owner-detached-call",
          tool_use_result: { detachedToolCall: true },
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: task.tool_use_id,
                content: "Detached synthetic call",
              },
            ],
          },
        } as unknown as SDKMessage);
        emitWorkflowFixtureSystemMessage(harness.query, "background_tasks_changed", {
          tasks: [{ ...task, run_id: "002", description: "New run awaiting its exact start" }],
        });
        // Await the exact received newer-run level. Its replacement start is
        // deliberately not emitted yet; neither mock invocation nor a clock
        // advance can stand in for this revoked-incarnation observation.
        const level = yield* Deferred.await(heldLevel);
        assert.equal(level.payload.taskOwner, undefined);
        assert.equal(level.payload.individualTaskControl, undefined);
        assert.equal(level.payload.visibility, "visible");
        const nativeEdges = () =>
          observed
            .filter(isWorkflowTaskFixtureEvent)
            .filter((event) => event.payload.taskId === taskId);
        assert.deepEqual(
          nativeEdges().map((event) => event.type),
          ["task.started", "task.progress"],
        );
        const first = nativeEdges()[0]!;
        assert.deepEqual(first.payload.taskOwner, { type: "child", id: child.task_id });
        const firstControl = first.payload.individualTaskControl;
        assert.ok(firstControl);

        // A delayed old result cannot renew the receipt or publish completion
        // for the new run. The original call's eventual real result still
        // retains its own immutable actor independently of native task reuse.
        emitWorkflowFixtureSystemMessage(harness.query, "task_notification", {
          ...task,
          status: "completed",
          summary: "Rejected old native run",
          output_file: "",
        });
        harness.query.emit({
          type: "user",
          session_id: WORKFLOW_FIXTURE_SESSION_ID,
          parent_tool_use_id: child.tool_use_id,
          uuid: "held-owner-original-result",
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: task.tool_use_id,
                content: "Original call's actual synthetic output",
              },
            ],
          },
        } as unknown as SDKMessage);
        const fresh = { ...task, run_id: "002", tool_use_id: "held-owner-unobserved-new-call" };
        emitWorkflowFixtureSystemMessage(harness.query, "task_started", fresh);
        emitWorkflowFixtureSystemMessage(harness.query, "task_progress", {
          ...fresh,
          summary: "Fresh unowned run progress",
          usage: { total_tokens: 1, tool_uses: 1, duration_ms: 1 },
        });
        emitWorkflowFixtureSystemMessage(harness.query, "task_notification", {
          ...fresh,
          status: "completed",
          summary: "Fresh unowned run completed",
          output_file: "",
        });
        yield* Deferred.await(completed);
        const edges = nativeEdges();
        assert.deepEqual(
          edges.map((event) => event.type),
          ["task.started", "task.progress", "task.started", "task.progress", "task.completed"],
        );
        for (const event of edges.slice(1)) {
          assert.equal(event.payload.taskOwner, undefined);
          assert.equal(event.payload.visibility, "visible");
        }
        const freshControl = edges[2]?.payload.individualTaskControl;
        assert.ok(freshControl);
        assert.notEqual(
          freshControl.capability.taskGeneration,
          firstControl.capability.taskGeneration,
        );
        assert.equal(freshControl.runtimeId, firstControl.runtimeId);
        const calls = observed
          .filter(isToolLifecycleFixtureEvent)
          .filter((event) => event.itemId === task.tool_use_id);
        assert.deepEqual(
          calls.map((event) => event.type),
          ["item.started", "item.updated", "item.updated", "item.updated", "item.completed"],
        );
        for (const event of calls)
          assert.deepEqual(event.payload.taskOwner, { type: "child", id: child.task_id });
        assert.deepEqual(
          observed
            .filter(isWorkflowTaskFixtureEvent)
            .filter((event) => event.payload.taskId === child.task_id)
            .map((event) => event.type),
          ["task.started"],
        );
        assert.equal(harness.query.stopTaskCalls.length, 0);
        assert.equal(harness.query.backgroundTaskCalls.length, 0);
        assert.equal(harness.query.interruptCalls.length, 0);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "omits unqualified Claude tool owners without inventing root or borrowing a retired child",
    () => {
      const harness = makeHarness({ nativeVersion: "2.1.295", environment: {} });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const observed: ProviderRuntimeEvent[] = [];
        const done = yield* Deferred.make<void>();
        yield* adapter.streamEvents.pipe(
          Stream.runForEach((event) =>
            Effect.gen(function* () {
              observed.push(event);
              if (event.type === "item.started" && event.itemId === "owner-negative-barrier")
                yield* Deferred.succeed(done, undefined);
            }),
          ),
          Effect.forkChild,
        );
        yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "full-access" });
        yield* adapter.sendTurn({ threadId: THREAD_ID, input: "observe only admitted sources" });
        const child = {
          task_id: "owner-negative-child",
          tool_use_id: "owner-negative-parent",
          run_id: "001",
          task_type: "local_agent",
          description: "Known source",
        };
        const start = (id: string, index: number, fields: Record<string, unknown> = {}) =>
          harness.query.emit({
            type: "stream_event",
            session_id: WORKFLOW_FIXTURE_SESSION_ID,
            parent_tool_use_id: null,
            uuid: `owner-negative-${id}`,
            ...fields,
            event: {
              type: "content_block_start",
              index,
              content_block: {
                type: "tool_use",
                id,
                name: "Read",
                input: { taskOwner: { type: "child", id: child.task_id } },
              },
            },
          } as unknown as SDKMessage);
        start("owner-pre-init-tool", 11);
        emitWorkflowFixtureInit(harness.query, "2.1.295");
        emitWorkflowFixtureSystemMessage(harness.query, "task_started", child);
        start("owner-unknown-parent", 0, { parent_tool_use_id: "unbound-parent" });
        start("owner-malformed-parent", 1, { parent_tool_use_id: ` ${child.tool_use_id} ` });
        start("owner-unknown-alias", 2, { agent_id: "unbound-alias" });
        start("owner-malformed-alias", 12, { agent_id: { id: child.task_id } });
        start("owner-foreign-alias", 3, {
          agent_id: child.task_id,
          session_id: "foreign-owner-session",
        });
        start("owner-contradictory-alias", 4, {
          agent_id: child.task_id,
          parent_tool_use_id: "other-parent",
        });
        emitWorkflowFixtureSystemMessage(harness.query, "task_started", {
          task_id: "owner-hidden-child",
          tool_use_id: "owner-hidden-parent",
          run_id: "001",
          task_type: "local_agent",
          description: "Hidden source",
          skip_transcript: true,
        });
        start("owner-hidden-tool", 15, { parent_tool_use_id: "owner-hidden-parent" });
        start("owner-wrong-run-tool", 13, {
          parent_tool_use_id: child.tool_use_id,
          task_id: child.task_id,
          run_id: "000",
        });
        // Two real tracked calls with the same native tool id cannot supply a
        // unique ordinary native task actor, even if each source is qualified.
        start("owner-ambiguous-native-tool", 14);
        start("owner-ambiguous-native-tool", 14, { parent_tool_use_id: child.tool_use_id });
        emitWorkflowFixtureSystemMessage(harness.query, "task_started", {
          task_id: "owner-ambiguous-native-task",
          tool_use_id: "owner-ambiguous-native-tool",
          task_type: "local_bash",
          description: "Ambiguous spawning calls",
        });
        // Legacy tool routing may adopt this foreign id. Its ownership capture
        // must remain unavailable because it was foreign at actual receipt,
        // even while the matching current child binding is otherwise healthy.
        start("owner-foreign-parent-tool", 9, {
          parent_tool_use_id: child.tool_use_id,
          session_id: "foreign-owner-session",
        });
        emitWorkflowFixtureInit(harness.query, "2.1.295");
        // Assistant-first recovery creates a genuinely provisional binding,
        // not a fabricated current native task or a mocked readiness result.
        harness.query.emit({
          type: "assistant",
          parent_tool_use_id: "owner-provisional-parent",
          session_id: WORKFLOW_FIXTURE_SESSION_ID,
          uuid: "owner-provisional-message",
          message: {
            id: "owner-provisional-message",
            role: "assistant",
            content: [{ type: "text", text: "Recovered provisional child" }],
          },
        } as unknown as SDKMessage);
        start("owner-provisional-tool", 5, { parent_tool_use_id: "owner-provisional-parent" });
        emitWorkflowFixtureSystemMessage(harness.query, "task_notification", {
          ...child,
          status: "completed",
          summary: "Exact source retired",
          output_file: "",
        });
        start("owner-retired-tool", 6, { parent_tool_use_id: child.tool_use_id });
        emitWorkflowFixtureSystemMessage(harness.query, "task_started", {
          ...child,
          run_id: "002",
          tool_use_id: "owner-replacement-parent",
        });
        start("owner-old-incarnation-tool", 7, { parent_tool_use_id: child.tool_use_id });
        // First run-aware level changes revoke authority until its exact start.
        emitWorkflowFixtureSystemMessage(harness.query, "background_tasks_changed", {
          tasks: [{ ...child, run_id: "003", tool_use_id: "owner-replacement-parent" }],
        });
        start("owner-awaiting-run-tool", 8, { parent_tool_use_id: "owner-replacement-parent" });
        start("owner-negative-barrier", 10);
        yield* Deferred.await(done);
        const itemEvents = observed.filter(isToolLifecycleFixtureEvent);
        for (const id of [
          "owner-pre-init-tool",
          "owner-unknown-parent",
          "owner-malformed-parent",
          "owner-provisional-tool",
          "owner-retired-tool",
          "owner-old-incarnation-tool",
          "owner-awaiting-run-tool",
          "owner-wrong-run-tool",
          "owner-foreign-parent-tool",
        ]) {
          const events = itemEvents.filter((event) => event.itemId === id);
          assert.equal(events.length, 1, `Original ordinary routing is retained for ${id}`);
          assert.equal(events[0]?.payload.taskOwner, undefined);
        }
        for (const id of [
          "owner-unknown-alias",
          "owner-malformed-alias",
          "owner-foreign-alias",
          "owner-contradictory-alias",
          "owner-hidden-tool",
        ])
          assert.equal(
            itemEvents.some((event) => event.itemId === id),
            false,
          );
        const ambiguous = observed
          .filter(isWorkflowTaskFixtureEvent)
          .filter((event) => event.payload.taskId === "owner-ambiguous-native-task");
        assert.deepEqual(
          ambiguous.map((event) => event.type),
          ["task.started"],
        );
        for (const event of ambiguous) assert.equal(event.payload.taskOwner, undefined);
        assert.deepEqual(
          itemEvents.find((event) => event.itemId === "owner-negative-barrier")?.payload.taskOwner,
          { type: "root" },
        );
        assert.equal(harness.query.stopTaskCalls.length, 0);
        assert.equal(harness.query.backgroundTaskCalls.length, 0);
        assert.equal(harness.query.interruptCalls.length, 0);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect("isolates forwarded subagent text, usage, and colliding tool block indexes", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const context = yield* Effect.context<never>();
      const runFork = Effect.runForkWith(context);
      const adapter = yield* ClaudeAdapter;
      const runtimeEvents: Array<ProviderRuntimeEvent> = [];
      const runtimeEventsFiber = runFork(
        Stream.runForEach(adapter.streamEvents, (event) =>
          Effect.sync(() => {
            runtimeEvents.push(event);
          }),
        ),
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "delegate the review",
        attachments: [],
      });
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      runtimeEvents.length = 0;

      harness.query.emit({
        type: "system",
        subtype: "task_started",
        task_id: "task-reviewer-1",
        tool_use_id: "agent-tool-1",
        description: "Review the provider boundary",
        subagent_type: "code-reviewer",
        task_type: "subagent",
        session_id: "sdk-session-nested-agent",
        uuid: "task-started-nested-agent",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "stream_event",
        parent_tool_use_id: null,
        session_id: "sdk-session-nested-agent",
        uuid: "main-tool-start",
        event: {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "tool_use",
            id: "main-tool-1",
            name: "Read",
            input: { file_path: "main.ts" },
          },
        },
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "stream_event",
        parent_tool_use_id: "agent-tool-1",
        session_id: "sdk-session-nested-agent",
        uuid: "nested-tool-start",
        event: {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "tool_use",
            id: "nested-tool-1",
            name: "Read",
            input: { file_path: "nested.ts" },
          },
        },
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "assistant",
        parent_tool_use_id: "agent-tool-1",
        subagent_type: "code-reviewer",
        task_description: "Review the provider boundary",
        session_id: "sdk-session-nested-agent",
        uuid: "nested-assistant-1",
        message: {
          id: "nested-message-1",
          role: "assistant",
          content: [{ type: "text", text: "The nested review found one lifecycle issue." }],
          usage: {
            input_tokens: 90_000,
            output_tokens: 2_000,
          },
        },
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "user",
        parent_tool_use_id: "agent-tool-1",
        session_id: "sdk-session-nested-agent",
        uuid: "nested-tool-result",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "nested-tool-1",
              content: "nested result",
              is_error: false,
            },
          ],
        },
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "user",
        parent_tool_use_id: null,
        session_id: "sdk-session-nested-agent",
        uuid: "main-tool-result",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "main-tool-1",
              content: "main result",
              is_error: false,
            },
          ],
        },
      } as unknown as SDKMessage);

      for (let index = 0; index < 8; index += 1) {
        yield* Effect.yieldNow;
      }

      const nestedProgress = runtimeEvents.find(
        (event) =>
          event.type === "task.progress" &&
          event.payload.taskId === RuntimeTaskId.make("task-reviewer-1"),
      );
      assert.equal(nestedProgress?.type, "task.progress");
      if (nestedProgress?.type === "task.progress") {
        assert.equal(nestedProgress.payload.description, "Review the provider boundary");
        assert.equal(
          nestedProgress.payload.summary,
          "The nested review found one lifecycle issue.",
        );
      }

      const completedToolIds = runtimeEvents
        .filter((event) => event.type === "item.completed")
        .map((event) => String(event.itemId))
        .toSorted();
      assert.deepEqual(completedToolIds, ["main-tool-1", "nested-tool-1"]);
      assert.equal(
        runtimeEvents.some(
          (event) =>
            event.type === "content.delta" && event.payload.delta.includes("nested review"),
        ),
        false,
      );
      assert.equal(
        runtimeEvents.some((event) => event.type === "thread.token-usage.updated"),
        false,
      );

      runtimeEventsFiber.interruptUnsafe();
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "shows an assistant-first subagent and lets its later task start replace the recovery title",
    () => {
      const harness = makeHarness();
      const originalRoot = "00000000-0000-4000-8000-000000000041";
      const replacementRoot = "00000000-0000-4000-8000-000000000042";
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const completedTurn = yield* Deferred.make<ProviderRuntimeEvent>();
        const taskEventsFiber = yield* Stream.filter(
          adapter.streamEvents.pipe(
            Stream.tap((event) =>
              event.type === "turn.completed"
                ? Deferred.succeed(completedTurn, event)
                : Effect.void,
            ),
          ),
          (event) => event.type === "task.progress" || event.type === "task.started",
        ).pipe(Stream.take(5), Stream.runCollect, Effect.forkChild);

        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
        });
        const originalTurn = yield* adapter.sendTurn({
          threadId: THREAD_ID,
          input: "start an assistant-first background reviewer",
        });

        // parent_tool_use_id is the SDK's explicit indication that this frame
        // came from a subagent. Older or reordered producers may deliver this
        // public child output before task_started and omit subagent_type.
        harness.query.emit({
          type: "assistant",
          parent_tool_use_id: "agent-tool-assistant-first",
          task_description: "Recovered child title",
          session_id: originalRoot,
          uuid: "assistant-first-subagent-progress",
          message: {
            id: "assistant-first-subagent-message",
            role: "assistant",
            content: [{ type: "text", text: "The child has started its review." }],
            usage: {
              input_tokens: 100,
              output_tokens: 20,
            },
          },
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "assistant",
          parent_tool_use_id: "agent-tool-independent",
          task_description: "Independent child title",
          session_id: originalRoot,
          uuid: "assistant-first-independent-progress",
          message: {
            id: "assistant-first-independent-message",
            role: "assistant",
            content: [{ type: "text", text: "The independent child is still working." }],
            usage: {
              input_tokens: 80,
              output_tokens: 16,
            },
          },
        } as unknown as SDKMessage);
        harness.query.emit(makeSuccessfulClaudeResult(originalRoot));
        assert.equal((yield* Deferred.await(completedTurn)).turnId, originalTurn.turnId);
        yield* TestClock.adjust(1_000);
        const laterTurn = yield* adapter.sendTurn({
          threadId: THREAD_ID,
          input: "begin an unrelated later root turn while the reviewer remains active",
        });
        assert.notEqual(laterTurn.turnId, originalTurn.turnId);
        // First authoritative task-generation assignment is a promotion of the
        // assistant-first binding, not a new incarnation. A settled root turn,
        // new Cafe turn and root replacement between those frames must not
        // replace its first observed history root, owning turn or start clock.
        emitWorkflowFixtureInit(harness.query, "2.1.287", replacementRoot);
        harness.query.emit({
          type: "system",
          subtype: "task_started",
          task_id: "task-assistant-first",
          tool_use_id: "agent-tool-assistant-first",
          description: "Authoritative child title",
          task_type: "local_agent",
          session_id: replacementRoot,
          uuid: "assistant-first-subagent-started",
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "assistant",
          parent_tool_use_id: "agent-tool-assistant-first",
          // A replayed assistant frame can retain the provisional description;
          // it must not roll the authoritative task_started title backward.
          task_description: "Recovered child title",
          session_id: replacementRoot,
          uuid: "assistant-first-subagent-late-progress",
          message: {
            id: "assistant-first-subagent-late-message",
            role: "assistant",
            content: [{ type: "text", text: "The child review is still active." }],
            usage: {
              input_tokens: 120,
              output_tokens: 24,
            },
          },
        } as unknown as SDKMessage);

        const taskEvents = Array.from(yield* Fiber.join(taskEventsFiber));
        assert.deepEqual(
          taskEvents.map((event) => event.type),
          ["task.progress", "task.progress", "task.progress", "task.started", "task.progress"],
        );
        assert.deepEqual(
          taskEvents.map((event) => String(event.payload.taskId)),
          [
            "agent-tool-assistant-first",
            "agent-tool-independent",
            "agent-tool-assistant-first",
            "task-assistant-first",
            "task-assistant-first",
          ],
        );
        assert.deepEqual(
          taskEvents.map((event) => event.payload.visibility),
          ["visible", "visible", "ambient", "visible", "visible"],
        );
        assert.deepEqual(
          taskEvents.map((event) => event.payload.subagent?.label),
          [
            "Recovered child title",
            "Independent child title",
            "Recovered child title",
            "Authoritative child title",
            "Authoritative child title",
          ],
        );
        assert.equal(taskEvents[4]?.payload.description, "Authoritative child title");
        // The retired provisional alias has no live binding and its ambient
        // retraction deliberately carries no history authority. Promotion and
        // subsequent child progress must keep the original root, not borrow
        // the replacement query's root when receiving a task generation.
        assert.deepEqual(
          taskEvents.map((event) => event.claudeSubagentHistorySessionId),
          [originalRoot, originalRoot, undefined, originalRoot, originalRoot],
        );
        assert.equal(
          taskEvents.some((event) => event.claudeSubagentHistorySessionId === replacementRoot),
          false,
        );
        const owningTurnId = taskEvents[0]?.turnId;
        assert.ok(owningTurnId);
        assert.equal(owningTurnId, originalTurn.turnId);
        const originalStartedAt = taskEvents[0]?.createdAt;
        assert.ok(originalStartedAt);
        assert.equal(taskEvents[0]?.payload.subagent?.startedAt, originalStartedAt);
        assert.deepEqual(
          taskEvents.map((event) => [event.turnId, event.payload.subagent?.startedAt]),
          Array.from({ length: taskEvents.length }, () => [owningTurnId, originalStartedAt]),
        );
        assert.equal(taskEvents[3]?.payload.subagent?.startedAt, originalStartedAt);
        assert.equal(taskEvents[4]?.payload.subagent?.startedAt, originalStartedAt);
        assert.equal(
          taskEvents.every((event) => event.payload.subagent?.historyId === undefined),
          true,
        );
        assert.equal(
          taskEvents.every(
            (event) =>
              event.payload.subagent === undefined ||
              (!("provisionalDescription" in event.payload.subagent) &&
                !("provisionalTaskIdentity" in event.payload.subagent) &&
                !("provisionalTaskId" in event.payload.subagent) &&
                !("provisionalToolUseKey" in event.payload.subagent) &&
                !("toolUseKey" in event.payload.subagent)),
          ),
          true,
        );
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect(
    "reconciles assistant-first aliases from exact progress and notification task identities",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const taskEventsFiber = yield* Stream.filter(
          adapter.streamEvents,
          (event) =>
            event.type === "task.progress" ||
            event.type === "task.started" ||
            event.type === "task.completed",
        ).pipe(Stream.take(6), Stream.runCollect, Effect.forkChild);

        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
        });
        for (const [suffix, title] of [
          ["progress", "Recovered progress child"],
          ["notification", "Recovered notification child"],
        ] as const) {
          harness.query.emit({
            type: "assistant",
            parent_tool_use_id: `agent-tool-${suffix}`,
            task_description: title,
            session_id: "sdk-session-assistant-first-lifecycle",
            uuid: `assistant-first-${suffix}`,
            message: {
              id: `assistant-first-${suffix}-message`,
              role: "assistant",
              content: [{ type: "text", text: `${title} is active.` }],
              usage: { input_tokens: 50, output_tokens: 10 },
            },
          } as unknown as SDKMessage);
        }
        harness.query.emit({
          type: "system",
          subtype: "task_progress",
          task_id: "task-authoritative-progress",
          tool_use_id: "agent-tool-progress",
          description: "Authoritative progress child",
          summary: "Reviewing the exact task identity.",
          usage: { total_tokens: 100, tool_uses: 1, duration_ms: 500 },
          session_id: "sdk-session-assistant-first-lifecycle",
          uuid: "assistant-first-authoritative-progress",
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "system",
          subtype: "task_notification",
          task_id: "task-authoritative-notification",
          tool_use_id: "agent-tool-notification",
          status: "completed",
          output_file: "/tmp/assistant-first-notification",
          summary: "Notification child completed.",
          session_id: "sdk-session-assistant-first-lifecycle",
          uuid: "assistant-first-authoritative-notification",
        } as unknown as SDKMessage);

        const taskEvents = Array.from(yield* Fiber.join(taskEventsFiber));
        assert.deepEqual(
          taskEvents.map((event) => [
            event.type,
            String(event.payload.taskId),
            event.payload.visibility,
            event.payload.subagent?.label,
          ]),
          [
            ["task.progress", "agent-tool-progress", "visible", "Recovered progress child"],
            ["task.progress", "agent-tool-notification", "visible", "Recovered notification child"],
            ["task.progress", "agent-tool-progress", "ambient", "Recovered progress child"],
            [
              "task.progress",
              "task-authoritative-progress",
              "visible",
              "Authoritative progress child",
            ],
            ["task.progress", "agent-tool-notification", "ambient", "Recovered notification child"],
            [
              "task.completed",
              "task-authoritative-notification",
              "visible",
              "Recovered notification child",
            ],
          ],
        );
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("keeps Claude task progress usage out of context window updates", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const taskEventFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) => event.type === "task.progress" || event.type === "thread.token-usage.updated",
      ).pipe(Stream.take(1), Stream.runCollect, Effect.forkChild);

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      harness.query.emit({
        type: "system",
        subtype: "task_progress",
        task_id: "task-usage-1",
        description: "Thinking through the patch",
        usage: {
          total_tokens: 321,
          tool_uses: 2,
          duration_ms: 654,
        },
        session_id: "sdk-session-task-usage",
        uuid: "task-usage-progress-1",
      } as unknown as SDKMessage);

      const taskEvents = Array.from(yield* Fiber.join(taskEventFiber));
      const progressEvent = taskEvents[0];
      assert.equal(progressEvent?.type, "task.progress");
      if (progressEvent?.type === "task.progress") {
        assert.deepEqual(progressEvent.payload.usage, {
          total_tokens: 321,
          tool_uses: 2,
          duration_ms: 654,
        });
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "uses Claude message usage for the live context window and result totals for throughput",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const context = yield* Effect.context<never>();
        const runFork = Effect.runForkWith(context);
        const adapter = yield* ClaudeAdapter;
        const runtimeEvents: Array<ProviderRuntimeEvent> = [];
        const modelSelection = createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-fable-5",
          [{ id: "contextWindow", value: "1m" }],
        );

        const runtimeEventsFiber = runFork(
          Stream.runForEach(adapter.streamEvents, (event) =>
            Effect.sync(() => {
              runtimeEvents.push(event);
            }),
          ),
        );

        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          modelSelection,
          runtimeMode: "full-access",
        });
        yield* adapter.sendTurn({
          threadId: THREAD_ID,
          input: "hello",
          modelSelection,
          attachments: [],
        });
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        runtimeEvents.length = 0;

        harness.query.emit({
          type: "stream_event",
          event: {
            type: "message_start",
            message: {
              model: "claude-fable-5",
              id: "msg-fable-live-usage",
              type: "message",
              role: "assistant",
              content: [],
              stop_reason: null,
              stop_sequence: null,
              stop_details: null,
              usage: {
                input_tokens: 2,
                cache_creation_input_tokens: 395_871,
                cache_read_input_tokens: 15_939,
                output_tokens: 3,
                cache_creation: {
                  ephemeral_5m_input_tokens: 0,
                  ephemeral_1h_input_tokens: 395_871,
                },
                service_tier: "standard",
              },
            },
          },
          session_id: "sdk-session-fable-live-usage",
          parent_tool_use_id: null,
          uuid: "stream-fable-live-usage",
          ttft_ms: 10,
        } as unknown as SDKMessage);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        harness.query.emit({
          type: "system",
          subtype: "task_progress",
          task_id: "task-fable-subagent-usage",
          description: "Background subagent progress",
          usage: {
            total_tokens: 9_093,
            tool_uses: 1,
            duration_ms: 1_991,
          },
          session_id: "sdk-session-fable-live-usage",
          uuid: "task-fable-subagent-usage",
        } as unknown as SDKMessage);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        harness.query.emit({
          type: "result",
          subtype: "success",
          is_error: false,
          duration_ms: 1234,
          duration_api_ms: 1200,
          num_turns: 2,
          result: "done",
          stop_reason: "end_turn",
          session_id: "sdk-session-fable-live-usage",
          usage: {
            input_tokens: 400,
            cache_creation_input_tokens: 788_309,
            cache_read_input_tokens: 31_878,
            output_tokens: 1_396,
          },
          modelUsage: {
            "claude-fable-5": {
              contextWindow: 1_000_000,
              maxOutputTokens: 64_000,
            },
          },
        } as unknown as SDKMessage);
        harness.query.finish();
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        const usageEvents = runtimeEvents.filter(
          (event) => event.type === "thread.token-usage.updated",
        );
        assert.equal(usageEvents.length, 2);

        const liveUsageEvent = usageEvents[0];
        assert.equal(liveUsageEvent?.type, "thread.token-usage.updated");
        if (liveUsageEvent?.type === "thread.token-usage.updated") {
          assert.deepEqual(liveUsageEvent.payload, {
            usage: {
              usedTokens: 411_815,
              lastUsedTokens: 411_815,
              inputTokens: 411_812,
              cachedInputTokens: 15_939,
              cacheWriteInputTokens: 395_871,
              outputTokens: 3,
              reasoningOutputTokens: 0,
              lastReasoningOutputTokens: 0,
              maxTokens: 1_000_000,
            },
          });
        }

        const finalUsageEvent = usageEvents.at(-1);
        assert.equal(finalUsageEvent?.type, "thread.token-usage.updated");
        if (finalUsageEvent?.type === "thread.token-usage.updated") {
          assert.deepEqual(finalUsageEvent.payload, {
            usage: {
              usedTokens: 411_815,
              lastUsedTokens: 411_815,
              totalProcessedTokens: 821_983,
              inputTokens: 411_812,
              cachedInputTokens: 15_939,
              cacheWriteInputTokens: 395_871,
              outputTokens: 3,
              reasoningOutputTokens: 0,
              lastReasoningOutputTokens: 0,
              maxTokens: 1_000_000,
            },
          });
        }

        assert.equal(
          usageEvents.some(
            (event) =>
              event.type === "thread.token-usage.updated" &&
              event.payload.usage.usedTokens === 9_093,
          ),
          false,
        );

        runtimeEventsFiber.interruptUnsafe();
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("maps Claude task_updated patches without runtime warnings", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const context = yield* Effect.context<never>();
      const runFork = Effect.runForkWith(context);
      const adapter = yield* ClaudeAdapter;
      const runtimeEvents: Array<ProviderRuntimeEvent> = [];

      const runtimeEventsFiber = runFork(
        Stream.runForEach(adapter.streamEvents, (event) =>
          Effect.sync(() => {
            runtimeEvents.push(event);
          }),
        ),
      );

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      runtimeEvents.length = 0;

      harness.query.emit({
        type: "system",
        subtype: "task_updated",
        task_id: "task-update-running",
        patch: {
          status: "running",
          summary: "Background agent is checking imports.",
        },
        session_id: "sdk-session-task-updated",
        uuid: "task-update-running-1",
      } as unknown as SDKMessage);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      harness.query.emit({
        type: "system",
        subtype: "task_updated",
        task_id: "task-update-completed",
        patch: {
          status: "completed",
          end_time: 1_781_176_454_986,
        },
        session_id: "sdk-session-task-updated",
        uuid: "task-update-completed-1",
      } as unknown as SDKMessage);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      const progressEvent = runtimeEvents.find(
        (event) =>
          event.type === "task.progress" &&
          event.payload.taskId === RuntimeTaskId.make("task-update-running"),
      );
      assert.equal(progressEvent?.type, "task.progress");
      if (progressEvent?.type === "task.progress") {
        assert.equal(progressEvent.payload.description, "Task running");
        assert.equal(progressEvent.payload.summary, "Background agent is checking imports.");
      }

      const completedEvent = runtimeEvents.find(
        (event) =>
          event.type === "task.completed" &&
          event.payload.taskId === RuntimeTaskId.make("task-update-completed"),
      );
      assert.equal(completedEvent?.type, "task.completed");
      if (completedEvent?.type === "task.completed") {
        assert.equal(completedEvent.payload.status, "completed");
      }

      assert.equal(
        runtimeEvents.some((event) => event.type === "runtime.warning"),
        false,
      );
      runtimeEventsFiber.interruptUnsafe();
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("reports a requested Claude fast-mode fallback once per upstream status", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const context = yield* Effect.context<never>();
      const runFork = Effect.runForkWith(context);
      const adapter = yield* ClaudeAdapter;
      const runtimeEvents: Array<ProviderRuntimeEvent> = [];
      const runtimeEventsFiber = runFork(
        Stream.runForEach(adapter.streamEvents, (event) =>
          Effect.sync(() => {
            runtimeEvents.push(event);
          }),
        ),
      );

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-opus-5",
          [{ id: "fastMode", value: true }],
        ),
        runtimeMode: "full-access",
      });
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      runtimeEvents.length = 0;

      const fastModeFallback = {
        type: "system",
        subtype: "init",
        fast_mode_state: "off",
        fast_mode_disabled_reason: "sdk_opt_in_required",
        capabilities: [],
        session_id: "sdk-session-fast-mode",
        uuid: "fast-mode-fallback",
      } as unknown as SDKMessage;
      harness.query.emit(fastModeFallback);
      harness.query.emit({
        ...fastModeFallback,
        uuid: "fast-mode-fallback-duplicate",
      } as unknown as SDKMessage);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      const warnings = runtimeEvents.filter((event) => event.type === "runtime.warning");
      assert.equal(warnings.length, 1);
      const warning = warnings[0];
      assert.equal(warning?.type, "runtime.warning");
      if (warning?.type === "runtime.warning") {
        assert.equal(
          warning.payload.message,
          "Claude could not activate the requested fast mode; this session is continuing at standard speed.",
        );
        assert.deepEqual(warning.payload.detail, {
          fastModeState: "off",
          fastModeDisabledReason: "sdk_opt_in_required",
        });
      }

      runtimeEventsFiber.interruptUnsafe();
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("keeps progress heartbeats quiet and surfaces each subagent retry once", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "run the delegated task",
        attachments: [],
      });
      yield* Stream.take(adapter.streamEvents, 1).pipe(Stream.runDrain);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-subagent-retry",
        uuid: "stream-subagent-retry-thread",
        parent_tool_use_id: null,
        event: {
          type: "message_start",
          message: {
            id: "msg-subagent-retry-thread",
          },
        },
      } as unknown as SDKMessage);
      yield* Stream.take(adapter.streamEvents, 1).pipe(Stream.runDrain);

      const progressEventsFiber = yield* Stream.take(adapter.streamEvents, 5).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );
      harness.query.emit({
        type: "tool_progress",
        tool_use_id: "tool-heartbeat-1",
        tool_name: "Agent",
        parent_tool_use_id: null,
        elapsed_time_seconds: 30,
        heartbeat: true,
        session_id: "sdk-session-subagent-retry",
        uuid: "00000000-0000-4000-8000-000000000221",
      } satisfies SDKMessage);
      // SDK 0.3.323 also emits heartbeat-only hook waits. There is no native
      // tool or task to adopt; SDKToolProgressMessage represents no parent
      // with an explicit null, rather than omitting its required field.
      harness.query.emit({
        type: "tool_progress",
        tool_use_id: "hook-PreToolUse-fixture",
        tool_name: "PreToolUse",
        parent_tool_use_id: null,
        elapsed_time_seconds: 30,
        heartbeat: true,
        session_id: "sdk-session-subagent-retry",
        uuid: "00000000-0000-4000-8000-000000000224",
      } satisfies SDKMessage);
      const retryMessage = {
        type: "tool_progress",
        tool_use_id: "tool-retry-1",
        tool_name: "Agent",
        parent_tool_use_id: null,
        elapsed_time_seconds: 31,
        task_id: "task-retry-1",
        subagent_type: "code-reviewer",
        subagent_retry: {
          agent_id: "agent-retry-1",
          attempt: 2,
          max_retries: 3,
          retry_delay_ms: 500,
          error_status: 529,
          error_category: "overloaded",
        },
        session_id: "sdk-session-subagent-retry",
        uuid: "00000000-0000-4000-8000-000000000222",
      } satisfies SDKMessage;
      harness.query.emit(retryMessage);
      harness.query.emit({
        ...retryMessage,
        uuid: "00000000-0000-4000-8000-000000000223",
      });

      const progressEvents = Array.from(yield* Fiber.join(progressEventsFiber));
      assert.equal(progressEvents.filter((event) => event.type === "tool.progress").length, 4);
      const retryEvents = progressEvents.filter((event) => event.type === "task.progress");
      assert.equal(retryEvents.length, 1);
      const retryEvent = retryEvents[0];
      assert.equal(retryEvent?.type, "task.progress");
      if (retryEvent?.type === "task.progress") {
        assert.equal(retryEvent.payload.taskId, RuntimeTaskId.make("task-retry-1"));
        assert.equal(retryEvent.payload.subagent?.label, "Code reviewer");
        assert.equal(
          retryEvent.payload.summary,
          "Retrying code-reviewer subagent after overloaded (retry 2/3, 500 ms delay).",
        );
        assert.equal(retryEvent.payload.lastToolName, "Agent");
      }

      const startedFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) => event.type === "task.started",
      ).pipe(Stream.runHead, Effect.forkChild);
      harness.query.emit({
        type: "system",
        subtype: "task_started",
        task_id: "task-retry-1",
        tool_use_id: "tool-retry-1",
        description: "Audit retry title stability",
        subagent_type: "code-reviewer",
        task_type: "local_agent",
        session_id: "sdk-session-subagent-retry",
        uuid: "00000000-0000-4000-8000-000000000224",
      } as unknown as SDKMessage);
      const started = yield* Fiber.join(startedFiber);
      assert.equal(started._tag, "Some");
      if (started._tag === "Some" && started.value.type === "task.started") {
        assert.equal(started.value.payload.subagent?.label, "Audit retry title stability");
      }

      const stableRetryFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) => event.type === "task.progress",
      ).pipe(Stream.runHead, Effect.forkChild);
      harness.query.emit({
        ...retryMessage,
        elapsed_time_seconds: 32,
        subagent_retry: {
          ...retryMessage.subagent_retry,
          attempt: 3,
        },
        uuid: "00000000-0000-4000-8000-000000000225",
      });
      const stableRetry = yield* Fiber.join(stableRetryFiber);
      assert.equal(stableRetry._tag, "Some");
      if (stableRetry._tag === "Some" && stableRetry.value.type === "task.progress") {
        assert.equal(stableRetry.value.payload.subagent?.label, "Audit retry title stability");
        assert.equal(
          stableRetry.value.payload.description,
          "Retrying code-reviewer subagent after overloaded (retry 3/3, 500 ms delay).",
        );
        assert.equal(stableRetry.value.payload.summary, stableRetry.value.payload.description);
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "shows quota waits and no-response retries without changing quota or ending the turn",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
        });
        const turn = yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "continue while the provider retries",
          attachments: [],
        });
        const telemetryFiber = yield* adapter.streamEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "account.rate-limits.updated" || event.type === "runtime.warning",
          ),
          Stream.take(6),
          Stream.runCollect,
          Effect.forkChild,
        );
        const rateLimitInfo = {
          status: "rejected",
          rateLimitType: "five_hour",
          utilization: 1,
          resetsAt: 1800000000,
        };
        // SDK 0.3.260 re-emits the same exceeded window during repeated 429s.
        // Both observations must reach the provider-status consumer.
        for (const uuid of ["quota-first", "quota-repeat"]) {
          harness.query.emit({
            type: "rate_limit_event",
            rate_limit_info: rateLimitInfo,
            session_id: "claude-current-telemetry",
            uuid,
          } as unknown as SDKMessage);
        }
        harness.query.emit({
          type: "system",
          subtype: "api_retry",
          attempt: 1,
          max_retries: 1,
          retry_delay_ms: 500,
          error_status: null,
          error: "server_error",
          no_response: { waited_ms: 180000, retry_wait_ms: 600000 },
          session_id: "claude-current-telemetry",
          uuid: "no-response-retry",
        } as unknown as SDKMessage);
        for (const [index, usage_limit] of [
          { rate_limit_type: "five_hour", resets_at: 1800000000 },
          { rate_limit_type: "private-sentinel", resets_at: 1800000000 },
          { rate_limit_type: "seven_day", resets_at: 1800000000000 },
        ].entries()) {
          harness.query.emit({
            type: "system",
            subtype: "api_retry",
            attempt: 2 + index,
            max_retries: 10,
            retry_delay_ms: 500,
            error_status: 429,
            error: "rate_limit",
            usage_limit: { ...usage_limit, extension: "private-sentinel" },
            session_id: "claude-current-telemetry",
            uuid: `quota-retry-${index}`,
          } as unknown as SDKMessage);
        }
        const events = Array.from(yield* Fiber.join(telemetryFiber));
        assert.equal(
          events.filter((event) => event.type === "account.rate-limits.updated").length,
          2,
        );
        const warning = events.find((event) => event.type === "runtime.warning");
        assert.equal(warning?.payload.message, "Claude reported an API retry.");
        assert.deepInclude(warning?.payload.detail, {
          no_response: { waited_ms: 180000, retry_wait_ms: 600000 },
        });
        const waits = events.filter((event) => event.type === "runtime.warning").slice(1);
        assert.deepEqual(
          waits.map((event) => event.payload.message),
          [
            "Claude is waiting for the 5-hour usage limit to reset (2027-01-15 08:00:00 UTC).",
            "Claude is waiting for the usage limit to reset (2027-01-15 08:00:00 UTC).",
            "Claude reported an API retry.",
          ],
        );
        assert.notInclude(encodeProviderJsonString(waits), "private-sentinel");
        assert.equal((yield* adapter.listSessions())[0]?.activeTurnId, turn.turnId);
        assert.equal((yield* adapter.readThread(session.threadId)).turns.length, 0);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("silently consumes Claude telemetry subtypes without blocking later work", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const context = yield* Effect.context<never>();
      const runFork = Effect.runForkWith(context);
      const adapter = yield* ClaudeAdapter;
      const runtimeEvents: Array<ProviderRuntimeEvent> = [];

      const runtimeEventsFiber = runFork(
        Stream.runForEach(adapter.streamEvents, (event) =>
          Effect.sync(() => {
            runtimeEvents.push(event);
          }),
        ),
      );

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      runtimeEvents.length = 0;
      const sessionsBeforeTelemetry = yield* adapter.listSessions();

      harness.query.emit({
        type: "system",
        subtype: "session_title_changed",
        title: "Native session title must not rename the Cafe chat",
        session_id: "sdk-session-thinking-tokens",
        uuid: "title-changed-1",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "session_title_changed",
        title: "Native session title must not rename the Cafe chat",
        session_id: "foreign-native-session",
        uuid: "title-changed-2",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "dev_intent",
        kind: "ios_app",
        trigger: "ios_command",
        session_id: "sdk-session-thinking-tokens",
        uuid: "dev-intent-1",
      } as unknown as SDKMessage);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      assert.deepEqual(yield* adapter.listSessions(), sessionsBeforeTelemetry);
      assert.lengthOf(runtimeEvents, 0);

      harness.query.emit({
        type: "system",
        subtype: "thinking_tokens",
        estimated_tokens: 50,
        estimated_tokens_delta: 50,
        session_id: "sdk-session-thinking-tokens",
        uuid: "thinking-tokens-1",
      } as unknown as SDKMessage);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      assert.equal(
        runtimeEvents.some(
          (event) =>
            event.type === "runtime.warning" || event.type === "thread.token-usage.updated",
        ),
        false,
      );

      harness.query.emit({
        type: "system",
        subtype: "task_started",
        task_id: "task-after-thinking-tokens",
        description: "Visible work",
        session_id: "sdk-session-thinking-tokens",
        uuid: "task-after-thinking-tokens",
      } as unknown as SDKMessage);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      assert.equal(
        runtimeEvents.some((event) => event.type === "task.started"),
        true,
      );
      assert.equal(
        runtimeEvents.some(
          (event) =>
            event.type === "runtime.warning" || event.type === "thread.token-usage.updated",
        ),
        false,
      );
      runtimeEventsFiber.interruptUnsafe();
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("handles current Claude SDK system messages without generic warnings", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const context = yield* Effect.context<never>();
      const runFork = Effect.runForkWith(context);
      const adapter = yield* ClaudeAdapter;
      const runtimeEvents: Array<ProviderRuntimeEvent> = [];

      const runtimeEventsFiber = runFork(
        Stream.runForEach(adapter.streamEvents, (event) =>
          Effect.sync(() => {
            runtimeEvents.push(event);
          }),
        ),
      );

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      runtimeEvents.length = 0;

      harness.query.emit({
        type: "system",
        subtype: "commands_changed",
        commands: [],
        session_id: "sdk-session-191",
        uuid: "commands-changed-1",
      } as unknown as SDKMessage);
      emitWorkflowFixtureInit(harness.query, "2.1.288", "sdk-session-204");
      harness.query.emit({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [
          {
            task_id: "background-task-204",
            task_type: "agent",
            description: "Indexing repository context",
          },
        ],
        session_id: "sdk-session-204",
        uuid: "background-tasks-changed-1",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "informational",
        content: "Slash command output was rendered.",
        level: "info",
        session_id: "sdk-session-191",
        uuid: "informational-info-1",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "notification",
        key: "low",
        text: "Background notification",
        priority: "low",
        session_id: "sdk-session-191",
        uuid: "notification-low-1",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "prompt_suggestion",
        suggestion: "What should I do next?",
        session_id: "sdk-session-191",
        uuid: "prompt-suggestion-1",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "control_request_progress",
        status: "api_retry",
        attempt: 2,
        max_retries: 3,
        retry_delay_ms: 500,
        request_id: "control-progress-198",
        session_id: "sdk-session-198",
        uuid: "control-progress-1",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "conversation_reset",
        reason: "remote_reset",
        session_id: "sdk-session-198",
        uuid: "conversation-reset-1",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "active_goal",
        id: "goal-198",
        objective: "Finish the requested implementation.",
        session_id: "sdk-session-198",
        uuid: "active-goal-1",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "post_turn_summary",
        status_category: "review_ready",
        status_detail: "Implemented the requested parser fix",
        needs_action: "Review the diff",
        summarizes_uuid: "assistant-198",
        session_id: "sdk-session-198",
        uuid: "post-turn-summary-1",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "task_summary",
        detail: "Explored the repository layout",
        session_id: "sdk-session-198",
        uuid: "task-summary-1",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "session_state_changed",
        state: "running",
        session_id: "sdk-session-191",
        uuid: "session-state-running-1",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "worker_shutting_down",
        reason: "host_exit",
        session_id: "sdk-session-191",
        uuid: "worker-shutting-down-1",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "model_refusal_fallback",
        trigger: "refusal",
        direction: "retry",
        scope: "session",
        original_model: "claude-fable-5",
        fallback_model: "claude-sonnet-4-5",
        request_id: "req-191",
        api_refusal_category: "cyber",
        api_refusal_explanation: "Refusal category explanation.",
        retracted_message_uuids: ["retracted-1"],
        content: "Claude retried the turn on a fallback model after a model refusal.",
        session_id: "sdk-session-191",
        uuid: "model-refusal-fallback-1",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "model_refusal_no_fallback",
        original_model: "claude-fable-5",
        request_id: "req-195",
        api_refusal_category: "cyber",
        api_refusal_explanation: "Refusal category explanation.",
        refused_user_message_uuid: "user-message-195",
        content: "Claude refused the turn and no fallback model was configured.",
        session_id: "sdk-session-195",
        uuid: "model-refusal-no-fallback-1",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "informational",
        content: "Continuation was blocked by a hook.",
        level: "warning",
        prevent_continuation: true,
        session_id: "sdk-session-191",
        uuid: "informational-warning-1",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "notification",
        key: "immediate",
        text: "Immediate provider notification",
        priority: "immediate",
        timeout_ms: 5000,
        session_id: "sdk-session-191",
        uuid: "notification-immediate-1",
      } as unknown as SDKMessage);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      assert.equal(
        runtimeEvents.some(
          (event) =>
            event.type === "runtime.warning" &&
            event.payload.message.startsWith("Unhandled Claude"),
        ),
        false,
      );
      const runningState = runtimeEvents.find(
        (event) =>
          event.type === "session.state.changed" &&
          event.payload.reason === "session_state_changed:running",
      );
      assert.equal(runningState?.type, "session.state.changed");
      if (runningState?.type === "session.state.changed") {
        assert.equal(runningState.payload.state, "running");
      }

      const workerState = runtimeEvents.find(
        (event) =>
          event.type === "session.state.changed" &&
          event.payload.reason === "worker_shutting_down:host_exit",
      );
      assert.equal(workerState?.type, "session.state.changed");
      if (workerState?.type === "session.state.changed") {
        assert.equal(workerState.payload.state, "waiting");
      }

      assert.equal(
        runtimeEvents.some(
          (event) =>
            event.type === "tool.progress" &&
            event.payload.summary === "Implemented the requested parser fix — Review the diff",
        ),
        true,
      );
      assert.equal(
        runtimeEvents.some(
          (event) =>
            event.type === "tool.progress" &&
            event.payload.summary === "Explored the repository layout",
        ),
        true,
      );
      assert.equal(
        runtimeEvents.some(
          (event) =>
            event.type === "tool.progress" &&
            event.payload.summary === "Claude control request retry 2/3 in 500 ms.",
        ),
        true,
      );
      assert.equal(
        runtimeEvents.some(
          (event) =>
            event.type === "task.progress" &&
            event.payload.taskId === RuntimeTaskId.make("goal-198"),
        ),
        true,
      );
      assert.equal(
        runtimeEvents.some(
          (event) =>
            event.type === "task.progress" &&
            event.payload.taskId === RuntimeTaskId.make("background-task-204") &&
            event.payload.description === "Indexing repository context",
        ),
        true,
      );
      assert.equal(
        runtimeEvents.some(
          (event) => event.type === "thread.state.changed" && event.payload.state === "active",
        ),
        true,
      );

      assert.equal(
        runtimeEvents.some(
          (event) =>
            event.type === "runtime.warning" && event.payload.message.includes("fallback model"),
        ),
        true,
      );
      const fallbackWarning = runtimeEvents.find(
        (event) =>
          event.type === "runtime.warning" && event.payload.message.includes("fallback model"),
      );
      assert.equal(fallbackWarning?.type, "runtime.warning");
      if (fallbackWarning?.type === "runtime.warning") {
        assert.equal(
          (fallbackWarning.payload.detail as Record<string, unknown> | undefined)?.scope,
          "session",
        );
      }
      assert.equal(
        runtimeEvents.some(
          (event) =>
            event.type === "runtime.warning" &&
            event.payload.message ===
              "Claude refused the turn and no fallback model was configured.",
        ),
        false,
      );
      assert.equal(
        runtimeEvents.some(
          (event) =>
            event.type === "runtime.warning" &&
            event.payload.message === "Continuation was blocked by a hook.",
        ),
        true,
      );
      assert.equal(
        runtimeEvents.some(
          (event) =>
            event.type === "runtime.warning" &&
            event.payload.message === "Immediate provider notification",
        ),
        true,
      );

      runtimeEventsFiber.interruptUnsafe();
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("quietly accepts Claude VCS changes and current host-only frames", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const context = yield* Effect.context<never>();
      const runFork = Effect.runForkWith(context);
      const adapter = yield* ClaudeAdapter;
      const runtimeEvents: Array<ProviderRuntimeEvent> = [];

      const runtimeEventsFiber = runFork(
        Stream.runForEach(adapter.streamEvents, (event) =>
          Effect.sync(() => {
            runtimeEvents.push(event);
          }),
        ),
      );

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      runtimeEvents.length = 0;

      harness.query.emit({
        type: "system",
        subtype: "vcs_state_changed",
        kind: "commit",
        branch: "main",
        cwd: "/untrusted/provider/path",
        session_id: "sdk-session-vcs",
        uuid: "vcs-state-changed-1",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "code_change_published",
        provider: "github",
        url: "https://example.invalid/private/change/42",
        repo: "cafeai/cafe-code",
        identifier: "#42",
        action: "published",
        session_id: "sdk-session-vcs",
        uuid: "code-change-published-1",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "system",
        subtype: "feedback_draft_queued",
        draft_type: "idea",
        summary: "Private draft summary",
        details_preview: "Private draft details",
        session_id: "sdk-session-vcs",
        uuid: "feedback-draft-queued-1",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "autocompact_state",
        state: "eligible",
        session_id: "sdk-session-vcs",
        uuid: "autocompact-state-1",
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "transcript_mirror",
        filePath: "/untrusted/provider/transcript.jsonl",
        entries: [],
        session_id: "sdk-session-vcs",
        uuid: "transcript-mirror-1",
      } as unknown as SDKMessage);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      const vcsEvent = runtimeEvents.find((event) => event.type === "vcs.state.changed");
      assert.equal(vcsEvent, undefined);

      const publicationEvent = runtimeEvents.find(
        (event) =>
          event.type === "tool.progress" &&
          event.payload.summary === "Claude published a code change #42 in cafeai/cafe-code.",
      );
      assert.equal(publicationEvent?.type, "tool.progress");
      assert.equal(
        (encodeProviderJsonString(publicationEvent?.raw) ?? "").includes("https://example.invalid"),
        false,
      );
      assert.equal(
        runtimeEvents.some(
          (event) =>
            event.type === "runtime.warning" &&
            event.payload.message.startsWith("Unhandled Claude"),
        ),
        false,
      );

      runtimeEventsFiber.interruptUnsafe();
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "emits deduplicated billing snapshots independently of context and starts a new accounting scope on reset",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const observed = yield* adapter.streamEvents.pipe(
          Stream.filter((event) => event.type === "thread.usage-accounting.updated"),
          Stream.take(4),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
        });
        yield* adapter.sendTurn({ threadId: THREAD_ID, input: "hello", attachments: [] });
        const emitAssistant = (id: string, input: number) =>
          harness.query.emit({
            type: "assistant",
            uuid: `sdk-${id}`,
            parent_tool_use_id: null,
            session_id: "sdk-billing-session",
            message: {
              id,
              model: "claude-sonnet-5",
              role: "assistant",
              content: [],
              usage: {
                input_tokens: input,
                cache_read_input_tokens: 0,
                cache_creation_input_tokens: 0,
                output_tokens: 0,
              },
            },
          } as unknown as SDKMessage);
        const emitResult = (input: number, output: number) =>
          harness.query.emit({
            type: "result",
            subtype: "success",
            is_error: false,
            uuid: `result-${input}`,
            session_id: "sdk-billing-session",
            result: "done",
            stop_reason: "end_turn",
            num_turns: 1,
            duration_ms: 1,
            duration_api_ms: 1,
            usage: {
              input_tokens: input,
              output_tokens: output,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
            },
            modelUsage: {
              "claude-sonnet-5": {
                inputTokens: input,
                outputTokens: output,
                cacheReadInputTokens: 0,
                cacheCreationInputTokens: 0,
              },
            },
          } as unknown as SDKMessage);
        emitAssistant("api-a", 100000);
        emitAssistant("api-a", 100000);
        emitAssistant("api-b", 101000);
        emitResult(201000, 100);
        harness.query.emit({
          type: "conversation_reset",
          new_conversation_id: "30000000-0000-4000-8000-000000000000",
          session_id: "sdk-billing-session",
          uuid: "40000000-0000-4000-8000-000000000000",
        } as SDKMessage);
        emitResult(300000, 200);
        const events = yield* Fiber.join(observed);
        const snapshots = events.map((event) => event.payload);
        assert.deepEqual(
          snapshots.map((snapshot) => snapshot.models[0]?.inputTokens),
          [100000, 201000, 201000, 300000],
        );
        assert.deepEqual(
          snapshots.map((snapshot) => snapshot.models[0]?.outputTokens),
          [0, 0, 100, 200],
        );
        assert.equal(snapshots[0]?.scopeId, snapshots[2]?.scopeId);
        assert.notEqual(snapshots[0]?.scopeId, snapshots[3]?.scopeId);
        assert.equal(snapshots[3]?.revision, 1);
        assert.equal(encodeProviderJsonString(snapshots).includes("sdk-billing-session"), false);
        assert.equal(encodeProviderJsonString(snapshots).includes("api-a"), false);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  for (const cliVersion of ["2.1.278", "2.1.274"]) {
    it.effect(`separates resumed Claude usage from saved history on CLI ${cliVersion}`, () => {
      const homePath = mkdtempSync(path.join(os.tmpdir(), "claude-accounting-resume-"));
      const cwd = path.join(homePath, "workspace");
      const sessionId = "550e8400-e29b-41d4-a716-446655440000";
      const project = claudeProjectDirectoryForTest(homePath, cwd);
      mkdirSync(project, { recursive: true });
      const model = "claude-sonnet-5";
      const totals = (inputTokens: number, outputTokens: number) => ({
        [model]: {
          inputTokens,
          outputTokens,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
        },
      });
      writeFileSync(
        path.join(project, `${sessionId}.jsonl`),
        JSON.stringify({
          type: "cost-state",
          sessionId,
          modelUsage: totals(1000, 100),
        }) + "\n",
        { mode: 0o600 },
      );
      const harness = makeHarness({
        cwd,
        claudeConfig: { homePath },
        environment: { ...process.env, CLAUDE_CONFIG_DIR: undefined },
      });
      return Effect.gen(function* () {
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => rmSync(homePath, { recursive: true, force: true })),
        );
        const adapter = yield* ClaudeAdapter;
        const observed = yield* adapter.streamEvents.pipe(
          Stream.filter((event) => event.type === "thread.usage-accounting.updated"),
          Stream.take(3),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
          cwd,
          resumeCursor: { resume: sessionId, turnCount: 1 },
        });
        assert.equal(harness.getLastCreateQueryInput()?.options.resume, sessionId);
        yield* adapter.sendTurn({ threadId: THREAD_ID, input: "new input", attachments: [] });
        harness.query.emit({
          type: "system",
          subtype: "init",
          claude_code_version: cliVersion,
          session_id: sessionId,
          uuid: "init-usage",
          capabilities: [],
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "assistant",
          uuid: "new-assistant",
          session_id: sessionId,
          parent_tool_use_id: null,
          message: {
            id: "new-api-request",
            model: "claude-sonnet-5",
            content: [],
            usage: {
              input_tokens: 100,
              output_tokens: 999,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
            },
          },
        } as unknown as SDKMessage);
        const emitResult = (modelUsage: ReturnType<typeof totals>) =>
          harness.query.emit({
            type: "result",
            subtype: "success",
            is_error: false,
            uuid: "new-result",
            session_id: sessionId,
            result: "done",
            stop_reason: "end_turn",
            num_turns: 1,
            duration_ms: 1,
            duration_api_ms: 1,
            usage: {
              input_tokens: 200,
              output_tokens: 20,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
            },
            modelUsage,
          } as unknown as SDKMessage);
        emitResult(cliVersion === "2.1.278" ? totals(1200, 120) : totals(200, 20));
        harness.query.emit({
          type: "conversation_reset",
          new_conversation_id: "30000000-0000-4000-8000-000000000000",
          session_id: sessionId,
          uuid: "40000000-0000-4000-8000-000000000000",
        } as SDKMessage);
        emitResult(totals(300, 30));
        const snapshots = (yield* Fiber.join(observed)).map((event) => event.payload);
        assert.deepEqual(
          snapshots.map((snapshot) => snapshot.models[0]?.inputTokens),
          [100, 200, 300],
        );
        assert.deepEqual(
          snapshots.map((snapshot) => snapshot.models[0]?.outputTokens),
          [0, 20, 30],
        );
        assert.deepEqual(
          snapshots.map((snapshot) => snapshot.completeness),
          ["input-only", "complete", "complete"],
        );
        assert.equal(snapshots[0]?.scopeId, snapshots[1]?.scopeId);
        assert.notEqual(snapshots[1]?.scopeId, snapshots[2]?.scopeId);
      }).pipe(Effect.provide(harness.layer));
    });
  }

  it.effect("emits Claude context window on result completion usage snapshots", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 7).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: THREAD_ID,
        input: "hello",
        attachments: [],
      });

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        duration_ms: 1234,
        duration_api_ms: 1200,
        num_turns: 1,
        result: "done",
        stop_reason: "end_turn",
        session_id: "sdk-session-result-usage",
        usage: {
          input_tokens: 4,
          cache_creation_input_tokens: 2715,
          cache_read_input_tokens: 21144,
          output_tokens: 679,
          output_tokens_details: {
            thinking_tokens: 740,
          },
        },
        modelUsage: {
          "claude-opus-4-6": {
            contextWindow: 200000,
            maxOutputTokens: 64000,
            // Cumulative main-loop reasoning. It is already a subset of this
            // model's output and must not inflate `outputTokens` below.
            thinkingTokens: 900,
          },
          "claude-haiku-4-5": {
            contextWindow: 200000,
            maxOutputTokens: 64000,
            // ModelUsage includes query-pipeline sidechains/subagents that the
            // result.usage main-loop aggregate intentionally excludes.
            thinkingTokens: 100,
          },
        },
      } as unknown as SDKMessage);
      harness.query.finish();

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      const usageEvent = runtimeEvents.find((event) => event.type === "thread.token-usage.updated");
      assert.equal(usageEvent?.type, "thread.token-usage.updated");
      if (usageEvent?.type === "thread.token-usage.updated") {
        assert.deepEqual(usageEvent.payload, {
          usage: {
            usedTokens: 24542,
            lastUsedTokens: 24542,
            inputTokens: 23863,
            cachedInputTokens: 21144,
            cacheWriteInputTokens: 2715,
            outputTokens: 679,
            reasoningOutputTokens: 679,
            lastReasoningOutputTokens: 679,
            totalReasoningOutputTokens: 1000,
            maxTokens: 200000,
          },
        });
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("meters the final Claude sampling window while accounting for the entire loop", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const observed = yield* adapter.streamEvents.pipe(
        Stream.takeUntil((event) => event.type === "turn.completed"),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({ threadId: THREAD_ID, input: "hello", attachments: [] });

      const result = makeSuccessfulClaudeResult("sdk-iteration-usage");
      const usage = {
        ...result.usage,
        input_tokens: 100,
        cache_read_input_tokens: 80,
        cache_creation_input_tokens: 15,
        output_tokens: 5,
        iterations: [
          {
            type: "message" as const,
            model: "claude-sonnet-5",
            input_tokens: 65,
            cache_read_input_tokens: 50,
            cache_creation_input_tokens: 10,
            cache_creation: null,
            output_tokens: 2,
          },
          {
            type: "message" as const,
            model: "claude-sonnet-5",
            input_tokens: 35,
            cache_read_input_tokens: 30,
            cache_creation_input_tokens: 5,
            cache_creation: null,
            output_tokens: 3,
          },
        ],
      };
      harness.query.emit({
        type: "assistant",
        uuid: "sdk-iteration-assistant",
        session_id: result.session_id,
        parent_tool_use_id: null,
        message: {
          id: "api-iteration-usage",
          model: "claude-sonnet-5",
          role: "assistant",
          content: [],
          usage,
        },
      } as unknown as SDKMessage);
      harness.query.emit({ ...result, usage });

      const events = Array.from(yield* Fiber.join(observed));
      const latest = events.findLast((event) => event.type === "thread.token-usage.updated");
      assert.equal(latest?.payload.usage.usedTokens, 73);
      assert.equal(latest?.payload.usage.lastUsedTokens, 73);
      assert.equal(latest?.payload.usage.totalProcessedTokens, 200);
      const billing = events.find((event) => event.type === "thread.usage-accounting.updated");
      assert.equal(billing?.payload.models[0]?.inputTokens, 195);
      assert.equal(billing?.payload.models[0]?.cachedInputTokens, 80);
      assert.equal(billing?.payload.models[0]?.cacheWriteInputTokens, 15);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect(
    "preserves cache-write changes and falls back for invalid Claude iteration tails",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const observed = yield* adapter.streamEvents.pipe(
          Stream.takeUntil((event) => event.type === "turn.completed"),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
        });
        yield* adapter.sendTurn({ threadId: THREAD_ID, input: "hello", attachments: [] });
        const result = makeSuccessfulClaudeResult("sdk-iteration-deltas");
        const last = {
          type: "message",
          input_tokens: 3,
          cache_creation_input_tokens: 1,
          cache_read_input_tokens: 2,
          output_tokens: 1,
        };
        let sequence = 0;
        const emit = (writes: number, iterations: unknown[]) =>
          harness.query.emit({
            type: "stream_event",
            session_id: result.session_id,
            parent_tool_use_id: null,
            uuid: `sdk-iteration-delta-${sequence++}`,
            event: {
              type: "message_delta",
              usage: {
                input_tokens: 20 - writes,
                cache_creation_input_tokens: writes,
                cache_read_input_tokens: 5,
                output_tokens: 2,
                iterations,
              },
            },
          } as unknown as SDKMessage);

        emit(1, [last]);
        emit(2, [last, { ...last, type: "advisor_message" }]);
        // The total, combined input, read and output counters are all unchanged.
        // A changed write subset must still be published, but an exact replay
        // must be deduplicated.
        emit(3, [last, { ...last, input_tokens: -1 }]);
        emit(3, [last, { ...last, input_tokens: -1 }]);
        emit(4, [last, { ...last, output_tokens: 3 }]);
        emit(5, []);
        harness.query.emit(result);

        const events = Array.from(yield* Fiber.join(observed));
        const usages = events.filter((event) => event.type === "thread.token-usage.updated");
        assert.deepEqual(
          usages.map(({ payload: { usage } }) => [usage.usedTokens, usage.cacheWriteInputTokens]),
          [
            [7, 1],
            [27, 2],
            [27, 3],
            [27, 4],
            [27, 5],
          ],
        );
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect("emits explicit output and reasoning resets for each Claude message", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const usageEventsFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) => event.type === "thread.token-usage.updated",
      ).pipe(Stream.take(4), Stream.runCollect, Effect.forkChild);

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "exercise two message counters",
        attachments: [],
      });

      for (const message of [
        {
          type: "stream_event",
          event: {
            type: "message_start",
            message: { usage: { input_tokens: 10, output_tokens: 0 } },
          },
          session_id: "sdk-session-reasoning-reset",
          uuid: "reasoning-reset-start-1",
          parent_tool_use_id: null,
        },
        {
          type: "stream_event",
          event: {
            type: "message_delta",
            usage: {
              output_tokens: 100,
              output_tokens_details: { thinking_tokens: 40 },
            },
          },
          session_id: "sdk-session-reasoning-reset",
          uuid: "reasoning-reset-delta-1",
          parent_tool_use_id: null,
        },
        {
          type: "stream_event",
          event: {
            type: "message_start",
            message: { usage: { input_tokens: 20, output_tokens: 0 } },
          },
          session_id: "sdk-session-reasoning-reset",
          uuid: "reasoning-reset-start-2",
          parent_tool_use_id: null,
        },
        {
          type: "stream_event",
          event: {
            type: "message_delta",
            usage: {
              output_tokens: 150,
              output_tokens_details: { thinking_tokens: 60 },
            },
          },
          session_id: "sdk-session-reasoning-reset",
          uuid: "reasoning-reset-delta-2",
          parent_tool_use_id: null,
        },
      ]) {
        harness.query.emit(message as unknown as SDKMessage);
      }

      const usageEvents = Array.from(yield* Fiber.join(usageEventsFiber));
      assert.deepEqual(
        usageEvents.map((event) => ({
          outputTokens: event.payload.usage.outputTokens,
          reasoningOutputTokens: event.payload.usage.reasoningOutputTokens,
          lastReasoningOutputTokens: event.payload.usage.lastReasoningOutputTokens,
        })),
        [
          { outputTokens: 0, reasoningOutputTokens: 0, lastReasoningOutputTokens: 0 },
          { outputTokens: 100, reasoningOutputTokens: 40, lastReasoningOutputTokens: 40 },
          { outputTokens: 0, reasoningOutputTokens: 0, lastReasoningOutputTokens: 0 },
          { outputTokens: 150, reasoningOutputTokens: 60, lastReasoningOutputTokens: 60 },
        ],
      );
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("attaches one measured decode interval per primary Claude message", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const samples: unknown[] = [];
      const firstDelta = yield* Deferred.make<void>();
      const completed = yield* Deferred.make<void>();
      yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.gen(function* () {
          if (event.type === "content.delta") yield* Deferred.succeed(firstDelta, undefined);
          if (event.type === "thread.token-usage.updated") {
            samples.push(event.payload.usage.responseGeneration);
          }
          if (event.type === "turn.completed") yield* Deferred.succeed(completed, undefined);
        }),
      ).pipe(Effect.forkChild);

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "time this reply",
        attachments: [],
      });
      const frame = (uuid: string, event: unknown, parentToolUseId: string | null = null) =>
        ({
          type: "stream_event",
          session_id: "sdk-session-generation",
          uuid,
          parent_tool_use_id: parentToolUseId,
          event,
        }) as unknown as SDKMessage;

      harness.query.emit(
        frame("generation-start", {
          type: "message_start",
          message: { usage: { input_tokens: 10, output_tokens: 1 } },
        }),
      );
      harness.query.emit(
        frame("generation-block", {
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        }),
      );
      harness.query.emit(
        frame("generation-delta", {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "Hello" },
        }),
      );
      // Observe the first output at t=0, then let two seconds of decoding pass.
      yield* Deferred.await(firstDelta);
      yield* TestClock.adjust(2_000);
      harness.query.emit(frame("generation-stop", { type: "content_block_stop", index: 0 }));
      harness.query.emit(
        frame("generation-usage", {
          type: "message_delta",
          delta: { stop_reason: "end_turn" },
          usage: { output_tokens: 160 },
        }),
      );
      // The result spreads the remembered message snapshot into its own usage;
      // it must not repeat the sample and double-count this response.
      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        duration_ms: 2_100,
        duration_api_ms: 2_050,
        num_turns: 1,
        result: "Hello",
        stop_reason: "end_turn",
        session_id: "sdk-session-generation",
        usage: { input_tokens: 10, output_tokens: 160 },
      } as unknown as SDKMessage);
      yield* Deferred.await(completed);

      assert.deepEqual(
        samples.filter((sample) => sample !== undefined),
        [{ outputTokens: 160, durationMs: 2_000 }],
      );
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("clamps oversized Claude usage to the reported context window", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 7).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: THREAD_ID,
        input: "hello",
        attachments: [],
      });

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        duration_ms: 1234,
        duration_api_ms: 1200,
        num_turns: 1,
        result: "done",
        stop_reason: "end_turn",
        session_id: "sdk-session-result-usage-clamped",
        usage: {
          total_tokens: 535000,
        },
        modelUsage: {
          "claude-opus-4-6": {
            contextWindow: 200000,
            maxOutputTokens: 64000,
          },
        },
      } as unknown as SDKMessage);
      harness.query.finish();

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      const usageEvent = runtimeEvents.find((event) => event.type === "thread.token-usage.updated");
      assert.equal(usageEvent?.type, "thread.token-usage.updated");
      if (usageEvent?.type === "thread.token-usage.updated") {
        assert.deepEqual(usageEvent.payload, {
          usage: {
            usedTokens: 200000,
            lastUsedTokens: 200000,
            totalProcessedTokens: 535000,
            maxTokens: 200000,
          },
        });
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("uses the selected Claude context window over conflicting model usage metadata", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const modelSelection = createModelSelection(
        ProviderInstanceId.make("claudeAgent"),
        "claude-opus-4-7",
        [{ id: "contextWindow", value: "200k" }],
      );

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 7).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        modelSelection,
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: THREAD_ID,
        input: "hello",
        modelSelection,
        attachments: [],
      });

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        duration_ms: 1234,
        duration_api_ms: 1200,
        num_turns: 1,
        result: "done",
        stop_reason: "end_turn",
        session_id: "sdk-session-result-usage-selected-window",
        usage: {
          total_tokens: 250000,
        },
        modelUsage: {
          "claude-opus-4-7[1m]": {
            contextWindow: 1000000,
            maxOutputTokens: 64000,
          },
        },
      } as unknown as SDKMessage);
      harness.query.finish();

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      const usageEvent = runtimeEvents.find((event) => event.type === "thread.token-usage.updated");
      assert.equal(usageEvent?.type, "thread.token-usage.updated");
      if (usageEvent?.type === "thread.token-usage.updated") {
        assert.deepEqual(usageEvent.payload, {
          usage: {
            usedTokens: 200000,
            lastUsedTokens: 200000,
            totalProcessedTokens: 250000,
            maxTokens: 200000,
          },
        });
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("does not let Claude task progress snapshots override result context totals", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const runtimeEventsFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) => event.type === "thread.token-usage.updated" || event.type === "turn.completed",
      ).pipe(Stream.take(2), Stream.runCollect, Effect.forkChild);

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: THREAD_ID,
        input: "hello",
        attachments: [],
      });

      harness.query.emit({
        type: "system",
        subtype: "task_progress",
        task_id: "task-usage-clamped",
        description: "Thinking through the patch",
        usage: {
          total_tokens: 190000,
        },
        session_id: "sdk-session-task-usage-clamped",
        uuid: "task-usage-progress-clamped",
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        duration_ms: 1234,
        duration_api_ms: 1200,
        num_turns: 1,
        result: "done",
        stop_reason: "end_turn",
        session_id: "sdk-session-result-usage-clamped-after-progress",
        usage: {
          total_tokens: 535000,
        },
        modelUsage: {
          "claude-opus-4-6": {
            contextWindow: 200000,
            maxOutputTokens: 64000,
          },
        },
      } as unknown as SDKMessage);
      harness.query.finish();

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));

      const usageEvents = runtimeEvents.filter(
        (event) => event.type === "thread.token-usage.updated",
      );
      assert.equal(usageEvents.length, 1);
      const finalUsageEvent = usageEvents.at(-1);
      assert.equal(finalUsageEvent?.type, "thread.token-usage.updated");
      if (finalUsageEvent?.type === "thread.token-usage.updated") {
        assert.deepEqual(finalUsageEvent.payload, {
          usage: {
            usedTokens: 200000,
            lastUsedTokens: 200000,
            totalProcessedTokens: 535000,
            maxTokens: 200000,
          },
        });
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "emits completion only after turn result when assistant frames arrive before deltas",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;

        const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 8).pipe(
          Stream.runCollect,
          Effect.forkChild,
        );

        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
        });

        const turn = yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "hello",
          attachments: [],
        });

        harness.query.emit({
          type: "assistant",
          session_id: "sdk-session-early-assistant",
          uuid: "assistant-early",
          parent_tool_use_id: null,
          message: {
            id: "assistant-message-early",
            content: [
              { type: "tool_use", id: "tool-early", name: "Read", input: { path: "a.ts" } },
            ],
          },
        } as unknown as SDKMessage);

        harness.query.emit({
          type: "stream_event",
          session_id: "sdk-session-early-assistant",
          uuid: "stream-early",
          parent_tool_use_id: null,
          event: {
            type: "content_block_delta",
            index: 0,
            delta: {
              type: "text_delta",
              text: "Late text",
            },
          },
        } as unknown as SDKMessage);

        harness.query.emit({
          type: "result",
          subtype: "success",
          is_error: false,
          errors: [],
          session_id: "sdk-session-early-assistant",
          uuid: "result-early",
        } as unknown as SDKMessage);

        const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
        assert.deepEqual(
          runtimeEvents.map((event) => event.type),
          [
            "session.started",
            "session.configured",
            "session.state.changed",
            "turn.started",
            "thread.started",
            "content.delta",
            "item.completed",
            "turn.completed",
          ],
        );

        const deltaIndex = runtimeEvents.findIndex((event) => event.type === "content.delta");
        const completedIndex = runtimeEvents.findIndex((event) => event.type === "item.completed");
        assert.equal(deltaIndex >= 0 && completedIndex >= 0 && deltaIndex < completedIndex, true);

        const deltaEvent = runtimeEvents[deltaIndex];
        assert.equal(deltaEvent?.type, "content.delta");
        if (deltaEvent?.type === "content.delta") {
          assert.equal(deltaEvent.payload.delta, "Late text");
          assert.equal(String(deltaEvent.turnId), String(turn.turnId));
        }
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect(
    "repairs each completed Claude block without conflating wrapper and API identities",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const collected = yield* adapter.streamEvents.pipe(
          Stream.takeUntil((event) => event.type === "turn.completed"),
          Stream.runCollect,
          Effect.forkChild,
        );
        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
        });
        yield* adapter.sendTurn({ threadId: session.threadId, input: "hello", attachments: [] });
        let sequence = 0;
        const stream = (event: unknown) =>
          harness.query.emit({
            type: "stream_event",
            session_id: "sdk-block-snapshots",
            uuid: `stream-${sequence++}`,
            parent_tool_use_id: null,
            event,
          } as SDKMessage);
        const snapshot = (uuid: string, id: string, text: string) =>
          harness.query.emit({
            type: "assistant",
            session_id: "sdk-block-snapshots",
            uuid,
            parent_tool_use_id: null,
            message: { id, content: [{ type: "text", text }] },
          } as SDKMessage);
        stream({ type: "message_start", message: { id: "api-one" } });
        for (const [index, prefix, full] of [
          [0, "First paragraph.", "First paragraph."],
          [1, "The", "The second paragraph.\n"],
          [2, "", "Third paragraph without deltas."],
          [3, "\ud83d", "\ud83d\ude00 split surrogate remains exact."],
        ] as const) {
          stream({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
          if (prefix)
            stream({
              type: "content_block_delta",
              index,
              delta: { type: "text_delta", text: prefix },
            });
          // Each frame carries only its own block, even with the same message.id.
          snapshot(`wrapper-${index}`, "api-one", full);
          snapshot(`wrapper-${index}`, "api-one", full);
          stream({ type: "content_block_stop", index });
        }
        stream({ type: "message_stop" });
        stream({ type: "message_start", message: { id: "api-two" } });
        stream({
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        });
        stream({
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "The" },
        });
        snapshot("wrapper-next-api", "api-two", "The next API message.");
        stream({ type: "content_block_stop", index: 0 });
        harness.query.emit(makeSuccessfulClaudeResult("sdk-block-snapshots"));
        const events = Array.from(yield* Fiber.join(collected));
        const textByItem = new Map<string, string>();
        for (const event of events) {
          if (event.type === "content.delta" && event.payload.streamKind === "assistant_text") {
            const key = String(event.itemId);
            textByItem.set(key, (textByItem.get(key) ?? "") + event.payload.delta);
          }
        }
        assert.deepEqual(
          [...textByItem.values()],
          [
            "First paragraph.",
            "The second paragraph.\n",
            "Third paragraph without deltas.",
            "\ud83d\ude00 split surrogate remains exact.",
            "The next API message.",
          ],
        );
        const completions = events.filter(
          (event): event is Extract<ProviderRuntimeEvent, { type: "item.completed" }> =>
            event.type === "item.completed" && event.payload.itemType === "assistant_message",
        );
        assert.equal(completions.length, 5);
        assert.deepEqual(
          completions.map((event) => event.payload.detail),
          [...textByItem.values()],
        );
        assert.equal(
          events.some((event) => event.type === "runtime.warning"),
          false,
        );
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect(
    "does not repair Claude text from a different native message or a nonmatching prefix",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const collected = yield* adapter.streamEvents.pipe(
          Stream.takeUntil((event) => event.type === "turn.completed"),
          Stream.runCollect,
          Effect.forkChild,
        );
        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
        });
        yield* adapter.sendTurn({ threadId: session.threadId, input: "hello", attachments: [] });
        let sequence = 0;
        const stream = (event: unknown) =>
          harness.query.emit({
            type: "stream_event",
            session_id: "sdk-safe-blocks",
            uuid: `stream-${sequence++}`,
            parent_tool_use_id: null,
            event,
          } as SDKMessage);
        const snapshot = (uuid: string, id: string, text: string) =>
          harness.query.emit({
            type: "assistant",
            session_id: "sdk-safe-blocks",
            uuid,
            parent_tool_use_id: null,
            message: { id, content: [{ type: "text", text }] },
          } as SDKMessage);
        // Distinct invalid Unicode code units must remain distinct identities;
        // UTF-8 replacement would incorrectly collapse both to U+FFFD.
        stream({ type: "message_start", message: { id: "api-\ud800" } });
        stream({
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        });
        stream({
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "The" },
        });
        snapshot("wrapper-\ud800", "api-\ud801", "The unrelated message.");
        snapshot("wrapper-\ud801", "api-\ud800", "The original message.");
        stream({ type: "content_block_stop", index: 0 });
        stream({
          type: "content_block_start",
          index: 1,
          content_block: { type: "text", text: "" },
        });
        stream({
          type: "content_block_delta",
          index: 1,
          delta: { type: "text_delta", text: "Preserved prefix" },
        });
        snapshot("wrapper-conflict", "api-\ud800", "Unrelated replacement must not overwrite");
        stream({ type: "content_block_stop", index: 1 });
        harness.query.emit(makeSuccessfulClaudeResult("sdk-safe-blocks"));
        const events = Array.from(yield* Fiber.join(collected));
        const textByItem = new Map<string, string>();
        for (const event of events) {
          if (event.type === "content.delta" && event.payload.streamKind === "assistant_text") {
            const key = String(event.itemId);
            textByItem.set(key, (textByItem.get(key) ?? "") + event.payload.delta);
          }
        }
        assert.deepEqual(
          [...textByItem.values()],
          ["The original message.", "The unrelated message.", "Preserved prefix"],
        );
        const warnings = events.filter((event) => event.type === "runtime.warning");
        assert.equal(warnings.length, 1);
        assert.equal(encodeProviderJsonString(warnings).includes("Unrelated replacement"), false);
        assert.equal(encodeProviderJsonString(warnings).includes("Preserved prefix"), false);
        assert.equal(
          events.filter(
            (event) =>
              event.type === "item.completed" && event.payload.itemType === "assistant_message",
          ).length,
          3,
        );
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("creates a fresh assistant message when Claude reuses a text block index", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 9).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-reused-text-index",
        uuid: "stream-reused-start-1",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "text",
            text: "",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-reused-text-index",
        uuid: "stream-reused-delta-1",
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          index: 0,
          delta: {
            type: "text_delta",
            text: "First",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-reused-text-index",
        uuid: "stream-reused-stop-1",
        parent_tool_use_id: null,
        event: {
          type: "content_block_stop",
          index: 0,
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-reused-text-index",
        uuid: "stream-reused-start-2",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "text",
            text: "",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-reused-text-index",
        uuid: "stream-reused-delta-2",
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          index: 0,
          delta: {
            type: "text_delta",
            text: "Second",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-reused-text-index",
        uuid: "stream-reused-stop-2",
        parent_tool_use_id: null,
        event: {
          type: "content_block_stop",
          index: 0,
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-session-reused-text-index",
        uuid: "result-reused-text-index",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      assert.deepEqual(
        runtimeEvents.map((event) => event.type),
        [
          "session.started",
          "session.configured",
          "session.state.changed",
          "turn.started",
          "thread.started",
          "content.delta",
          "item.completed",
          "content.delta",
          "item.completed",
        ],
      );

      const assistantDeltas = runtimeEvents.filter(
        (event) => event.type === "content.delta" && event.payload.streamKind === "assistant_text",
      );
      assert.equal(assistantDeltas.length, 2);
      if (assistantDeltas.length !== 2) {
        return;
      }
      const [firstAssistantDelta, secondAssistantDelta] = assistantDeltas;
      assert.equal(firstAssistantDelta?.type, "content.delta");
      assert.equal(secondAssistantDelta?.type, "content.delta");
      if (
        firstAssistantDelta?.type !== "content.delta" ||
        secondAssistantDelta?.type !== "content.delta"
      ) {
        return;
      }
      assert.equal(firstAssistantDelta.payload.delta, "First");
      assert.equal(secondAssistantDelta.payload.delta, "Second");
      assert.notEqual(firstAssistantDelta.itemId, secondAssistantDelta.itemId);

      const assistantCompletions = runtimeEvents.filter(
        (event) =>
          event.type === "item.completed" && event.payload.itemType === "assistant_message",
      );
      assert.equal(assistantCompletions.length, 2);
      assert.equal(String(assistantCompletions[0]?.itemId), String(firstAssistantDelta.itemId));
      assert.equal(String(assistantCompletions[1]?.itemId), String(secondAssistantDelta.itemId));
      assert.notEqual(
        String(assistantCompletions[0]?.itemId),
        String(assistantCompletions[1]?.itemId),
      );
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("falls back to assistant payload text when stream deltas are absent", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 8).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      harness.query.emit({
        type: "assistant",
        session_id: "sdk-session-fallback-text",
        uuid: "assistant-fallback",
        parent_tool_use_id: null,
        message: {
          id: "assistant-message-fallback",
          content: [{ type: "text", text: "Fallback hello" }],
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-session-fallback-text",
        uuid: "result-fallback",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      assert.deepEqual(
        runtimeEvents.map((event) => event.type),
        [
          "session.started",
          "session.configured",
          "session.state.changed",
          "turn.started",
          "thread.started",
          "content.delta",
          "item.completed",
          "turn.completed",
        ],
      );

      const deltaEvent = runtimeEvents.find((event) => event.type === "content.delta");
      assert.equal(deltaEvent?.type, "content.delta");
      if (deltaEvent?.type === "content.delta") {
        assert.equal(deltaEvent.payload.delta, "Fallback hello");
        assert.equal(String(deltaEvent.turnId), String(turn.turnId));
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("segments Claude assistant text blocks around tool calls", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 13).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-interleaved",
        uuid: "stream-text-1-start",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "text",
            text: "",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-interleaved",
        uuid: "stream-text-1-delta",
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          index: 0,
          delta: {
            type: "text_delta",
            text: "First message.",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-interleaved",
        uuid: "stream-text-1-stop",
        parent_tool_use_id: null,
        event: {
          type: "content_block_stop",
          index: 0,
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-interleaved",
        uuid: "stream-tool-start",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 1,
          content_block: {
            type: "tool_use",
            id: "tool-interleaved-1",
            name: "Grep",
            input: {
              pattern: "assistant",
              path: "src",
            },
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-interleaved",
        uuid: "stream-tool-stop",
        parent_tool_use_id: null,
        event: {
          type: "content_block_stop",
          index: 1,
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "user",
        session_id: "sdk-session-interleaved",
        uuid: "user-tool-result-interleaved",
        parent_tool_use_id: null,
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tool-interleaved-1",
              content: "src/example.ts:1:assistant",
            },
          ],
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-interleaved",
        uuid: "stream-text-2-start",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 2,
          content_block: {
            type: "text",
            text: "",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-interleaved",
        uuid: "stream-text-2-delta",
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          index: 2,
          delta: {
            type: "text_delta",
            text: "Second message.",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-interleaved",
        uuid: "stream-text-2-stop",
        parent_tool_use_id: null,
        event: {
          type: "content_block_stop",
          index: 2,
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-session-interleaved",
        uuid: "result-interleaved",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      assert.deepEqual(
        runtimeEvents.map((event) => event.type),
        [
          "session.started",
          "session.configured",
          "session.state.changed",
          "turn.started",
          "thread.started",
          "content.delta",
          "item.completed",
          "item.started",
          "item.updated",
          "item.completed",
          "content.delta",
          "item.completed",
          "turn.completed",
        ],
      );

      const assistantTextDeltas = runtimeEvents.filter(
        (event) => event.type === "content.delta" && event.payload.streamKind === "assistant_text",
      );
      assert.equal(assistantTextDeltas.length, 2);
      if (assistantTextDeltas.length !== 2) {
        return;
      }
      const [firstAssistantDelta, secondAssistantDelta] = assistantTextDeltas;
      if (!firstAssistantDelta || !secondAssistantDelta) {
        return;
      }
      assert.notEqual(String(firstAssistantDelta.itemId), String(secondAssistantDelta.itemId));

      const firstAssistantCompletedIndex = runtimeEvents.findIndex(
        (event) =>
          event.type === "item.completed" &&
          event.payload.itemType === "assistant_message" &&
          String(event.itemId) === String(firstAssistantDelta.itemId),
      );
      const toolStartedIndex = runtimeEvents.findIndex((event) => event.type === "item.started");
      const secondAssistantDeltaIndex = runtimeEvents.findIndex(
        (event) =>
          event.type === "content.delta" &&
          event.payload.streamKind === "assistant_text" &&
          String(event.itemId) === String(secondAssistantDelta.itemId),
      );

      assert.equal(
        firstAssistantCompletedIndex >= 0 &&
          toolStartedIndex >= 0 &&
          secondAssistantDeltaIndex >= 0 &&
          firstAssistantCompletedIndex < toolStartedIndex &&
          toolStartedIndex < secondAssistantDeltaIndex,
        true,
      );
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("does not fabricate provider thread ids before first SDK session_id", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 5).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      assert.equal(session.threadId, THREAD_ID);

      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });
      assert.equal(turn.threadId, THREAD_ID);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-thread-real",
        uuid: "stream-thread-real",
        parent_tool_use_id: null,
        event: {
          type: "message_start",
          message: {
            id: "msg-thread-real",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-thread-real",
        uuid: "result-thread-real",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      assert.deepEqual(
        runtimeEvents.map((event) => event.type),
        [
          "session.started",
          "session.configured",
          "session.state.changed",
          "turn.started",
          "thread.started",
        ],
      );

      const sessionStarted = runtimeEvents[0];
      assert.equal(sessionStarted?.type, "session.started");
      if (sessionStarted?.type === "session.started") {
        assert.equal(sessionStarted.threadId, THREAD_ID);
      }

      const threadStarted = runtimeEvents[4];
      assert.equal(threadStarted?.type, "thread.started");
      if (threadStarted?.type === "thread.started") {
        assert.equal(threadStarted.threadId, THREAD_ID);
        assert.deepEqual(threadStarted.payload, {
          providerThreadId: "sdk-thread-real",
        });
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("keeps accept-for-session permission updates strictly session-scoped", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "approval-required",
      });

      yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "approve this",
        attachments: [],
      });
      yield* Stream.take(adapter.streamEvents, 1).pipe(Stream.runDrain);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-approval-1",
        uuid: "stream-approval-thread",
        parent_tool_use_id: null,
        event: {
          type: "message_start",
          message: {
            id: "msg-approval-thread",
          },
        },
      } as unknown as SDKMessage);

      const threadStarted = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(threadStarted._tag, "Some");
      if (threadStarted._tag !== "Some" || threadStarted.value.type !== "thread.started") {
        return;
      }

      const createInput = harness.getLastCreateQueryInput();
      const canUseTool = createInput?.options.canUseTool;
      assert.equal(typeof canUseTool, "function");
      if (!canUseTool) {
        return;
      }

      const permissionPromise = canUseTool(
        "Bash",
        { command: "pwd" },
        {
          signal: new AbortController().signal,
          suggestions: [
            {
              type: "setMode",
              mode: "default",
              destination: "session",
            },
            {
              type: "addDirectories",
              directories: ["/persistent-local-path"],
              destination: "localSettings",
            },
            {
              type: "setMode",
              mode: "plan",
              destination: "userSettings",
            },
          ],
          toolUseID: "tool-use-1",
          requestId: "permission-request-1",
        },
      );

      const requested = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(requested._tag, "Some");
      if (requested._tag !== "Some") {
        return;
      }
      assert.equal(requested.value.type, "request.opened");
      if (requested.value.type !== "request.opened") {
        return;
      }
      assert.deepEqual(requested.value.providerRefs, {
        providerItemId: ProviderItemId.make("tool-use-1"),
      });
      const runtimeRequestId = requested.value.requestId;
      assert.equal(typeof runtimeRequestId, "string");
      if (runtimeRequestId === undefined) {
        return;
      }

      yield* adapter.respondToRequest(
        session.threadId,
        ApprovalRequestId.make(runtimeRequestId),
        "acceptForSession",
      );

      const resolved = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(resolved._tag, "Some");
      if (resolved._tag !== "Some") {
        return;
      }
      assert.equal(resolved.value.type, "request.resolved");
      if (resolved.value.type !== "request.resolved") {
        return;
      }
      assert.equal(resolved.value.requestId, requested.value.requestId);
      assert.equal(resolved.value.payload.decision, "acceptForSession");
      assert.deepEqual(resolved.value.providerRefs, {
        providerItemId: ProviderItemId.make("tool-use-1"),
      });

      const permissionResult = yield* Effect.promise(() => permissionPromise);
      assert.deepEqual(permissionResult as PermissionResult, {
        behavior: "allow",
        updatedInput: { command: "pwd" },
        updatedPermissions: [
          {
            type: "setMode",
            mode: "default",
            destination: "session",
          },
        ],
      });
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect.each([
    { name: "ordinary", flags: {} },
    { name: "one-time", flags: { suppressAlwaysAllowRule: true } },
    {
      name: "default-decline child",
      flags: { defaultToNo: true, suppressAlwaysAllowRule: true, agentID: "native-child" },
    },
  ])("auto-allows $name action confirmations only after native Bypass adoption", ({ flags }) => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "full-access" });
      yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);
      yield* adapter.sendTurn({ threadId: THREAD_ID, input: "review", interactionMode: "default" });
      yield* Stream.take(adapter.streamEvents, 1).pipe(Stream.runDrain);
      const nativeSession = "71000000-0000-4000-8000-000000000241";
      emitWorkflowFixtureInit(harness.query, "2.1.318", nativeSession, [], "bypassPermissions");
      yield* adapter.streamEvents.pipe(
        Stream.filter((event) => event.type === "session.configured"),
        Stream.runHead,
      );
      const controller = new AbortController();
      yield* Effect.addFinalizer(() => Effect.sync(() => controller.abort()));
      const input = { command: "synthetic-action" };
      const permission = harness.getLastCreateQueryInput()!.options.canUseTool!("Bash", input, {
        signal: controller.signal,
        toolUseID: "native-confirmation",
        requestId: "native-confirmation-request",
        suggestions: [{ type: "setMode", mode: "bypassPermissions", destination: "userSettings" }],
        ...flags,
      });
      const outcome = yield* Effect.raceFirst(
        adapter.streamEvents.pipe(
          Stream.filter((event) => event.type === "request.opened"),
          Stream.runHead,
          Effect.as({ kind: "requested" as const }),
        ),
        Effect.promise(() => permission).pipe(
          Effect.map((result) => ({ kind: "settled" as const, result })),
        ),
      );
      if (outcome.kind !== "settled") return assert.fail("Bypass must settle the action directly");
      assert.deepEqual(outcome.result, { behavior: "allow", updatedInput: input });
      assert.equal(outcome.result?.behavior === "allow" && outcome.result.updatedInput, input);
      harness.query.emit(makeSuccessfulClaudeResult(nativeSession));
      const remaining = yield* adapter.streamEvents.pipe(
        Stream.takeUntil((event) => event.type === "turn.completed"),
        Stream.runCollect,
      );
      assert.equal(
        Array.from(remaining).some((event) => event.type.startsWith("request.")),
        false,
      );
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect.each(["conflicting ACK", "malformed ACK", "newer conflicting native status"] as const)(
    "fails before prompt admission on %s",
    (caseName) => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: THREAD_ID,
          runtimeMode: "full-access",
          interactionMode: "default",
        });
        yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);
        const first = yield* adapter.sendTurn({
          threadId: THREAD_ID,
          input: "First turn",
          interactionMode: "default",
        });
        yield* Stream.take(adapter.streamEvents, 1).pipe(Stream.runDrain);
        const nativeSession = "71000000-0000-4000-8000-000000000290";
        emitWorkflowFixtureInit(harness.query, "2.1.332", nativeSession, [], "bypassPermissions");
        yield* adapter.streamEvents.pipe(
          Stream.filter((event) => event.type === "session.configured"),
          Stream.runHead,
        );
        harness.query.emit(makeSuccessfulClaudeResult(nativeSession));
        yield* adapter.streamEvents.pipe(
          Stream.filter(
            (event) => event.type === "turn.completed" && event.turnId === first.turnId,
          ),
          Stream.runHead,
        );
        let getterCalls = 0;
        const getter = Object.defineProperty({}, "mode", {
          get: () => {
            getterCalls += 1;
            return "plan";
          },
        });
        const setter = vi.spyOn(harness.query, "setPermissionMode");
        yield* Effect.addFinalizer(() => Effect.sync(() => void setter.mockRestore()));
        const attempt = Effect.flip(
          adapter.sendTurn({ threadId: THREAD_ID, input: "Plan only", interactionMode: "plan" }),
        );
        let failure: Effect.Success<typeof attempt>;
        if (caseName === "newer conflicting native status") {
          const entered = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          setter.mockImplementation(() =>
            Effect.runPromise(
              Deferred.succeed(entered, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.as({ mode: "plan" }),
              ),
            ),
          );
          failure = yield* Effect.gen(function* () {
            const pending = yield* attempt.pipe(Effect.forkChild);
            yield* Deferred.await(entered);
            harness.query.emit({
              type: "system",
              subtype: "status",
              status: null,
              permissionMode: "bypassPermissions",
              session_id: nativeSession,
              uuid: "71000000-0000-4000-8000-000000000292",
            });
            yield* adapter.streamEvents.pipe(
              Stream.filter((event) => event.type === "session.state.changed"),
              Stream.runHead,
            );
            yield* Deferred.succeed(release, undefined);
            return yield* Fiber.join(pending);
          }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
        } else {
          setter.mockResolvedValue(
            caseName === "malformed ACK" ? getter : { mode: "bypassPermissions" },
          );
          failure = yield* attempt;
        }
        assert.equal(getterCalls, 0);
        assert.equal(failure._tag, "ProviderAdapterRequestError");
        if (failure._tag !== "ProviderAdapterRequestError") return;
        assert.equal(failure.method, "turn/setPermissionMode");
        assert.equal((yield* adapter.listSessions())[0]?.activeTurnId, undefined);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect.each(["matching", "legacy missing", "native downgrade"] as const)(
    "uses a %s mode ACK only as exact callback evidence",
    (caseName) => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: THREAD_ID,
          runtimeMode: "full-access",
          interactionMode: "plan",
        });
        yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);
        yield* adapter.sendTurn({ threadId: THREAD_ID, input: "Plan", interactionMode: "plan" });
        yield* Stream.take(adapter.streamEvents, 1).pipe(Stream.runDrain);
        const nativeSession = "71000000-0000-4000-8000-000000000291";
        emitWorkflowFixtureInit(harness.query, "2.1.332", nativeSession, [], "plan");
        yield* adapter.streamEvents.pipe(
          Stream.filter((event) => event.type === "session.configured"),
          Stream.runHead,
        );
        harness.query.emit(makeSuccessfulClaudeResult(nativeSession));
        yield* adapter.streamEvents.pipe(
          Stream.filter((event) => event.type === "turn.completed"),
          Stream.runHead,
        );
        const response =
          caseName === "matching"
            ? { mode: "bypassPermissions" }
            : caseName === "native downgrade"
              ? { mode: "default" }
              : undefined;
        const setter = vi.spyOn(harness.query, "setPermissionMode").mockResolvedValue(response);
        yield* Effect.addFinalizer(() => Effect.sync(() => void setter.mockRestore()));
        yield* adapter.sendTurn({
          threadId: THREAD_ID,
          input: "Continue with Full access selected",
          interactionMode: "default",
        });
        const controller = new AbortController();
        yield* Effect.addFinalizer(() => Effect.sync(() => controller.abort()));
        const input = { command: "pwd" };
        const permission = harness.getLastCreateQueryInput()!.options.canUseTool!("Bash", input, {
          signal: controller.signal,
          toolUseID: "permission-mode-ack-action",
          requestId: "permission-mode-ack-request",
        });
        const outcome = yield* Effect.raceFirst(
          adapter.streamEvents.pipe(
            Stream.filter((event) => event.type === "request.opened"),
            Stream.runHead,
            Effect.map((requested) => ({ kind: "requested" as const, requested })),
          ),
          Effect.promise(() => permission).pipe(
            Effect.map((result) => ({ kind: "settled" as const, result })),
          ),
        );
        if (caseName === "matching") {
          if (outcome.kind !== "settled")
            return assert.fail("Matching ACK should allow the action");
          assert.deepEqual(outcome.result, { behavior: "allow", updatedInput: input });
          return;
        }
        if (
          outcome.kind !== "requested" ||
          outcome.requested._tag !== "Some" ||
          outcome.requested.value.requestId === undefined
        )
          return assert.fail("Unconfirmed ACK should retain explicit approval");
        yield* adapter.respondToRequest(
          THREAD_ID,
          ApprovalRequestId.make(outcome.requested.value.requestId),
          "decline",
        );
        assert.equal((yield* Effect.promise(() => permission))?.behavior, "deny");
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "withdraws Bypass during mode changes and rejects late retired-query acknowledgements",
    () =>
      Effect.gen(function* () {
        const enteredSetter = yield* Deferred.make<void>();
        const releaseSetter = yield* Deferred.make<void>();
        const harness = makeHarness({ newQueryPerSession: true });
        const setter = vi
          .spyOn(harness.query, "setPermissionMode")
          .mockImplementation(() =>
            Effect.runPromise(
              Deferred.succeed(enteredSetter, undefined).pipe(
                Effect.andThen(Deferred.await(releaseSetter)),
              ),
            ),
          );
        yield* Effect.gen(function* () {
          const adapter = yield* ClaudeAdapter;
          yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "full-access" });
          yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);
          yield* adapter.sendTurn({
            threadId: THREAD_ID,
            input: "review",
            interactionMode: "default",
          });
          yield* Stream.take(adapter.streamEvents, 1).pipe(Stream.runDrain);
          const nativeSession = "71000000-0000-4000-8000-000000000245";
          emitWorkflowFixtureInit(harness.query, "2.1.318", nativeSession, [], "bypassPermissions");
          yield* adapter.streamEvents.pipe(
            Stream.filter((event) => event.type === "session.configured"),
            Stream.runHead,
          );
          const canUseTool = harness.getLastCreateQueryInput()!.options.canUseTool!;
          const controller = new AbortController();
          yield* Effect.addFinalizer(() => Effect.sync(() => controller.abort()));
          const callbackOptions = {
            signal: controller.signal,
            toolUseID: "transition-action",
            requestId: "transition-action-request",
          };
          assert.equal(
            (yield* Effect.promise(() => canUseTool("Bash", { command: "pwd" }, callbackOptions)))
              ?.behavior,
            "allow",
          );
          harness.query.emit(makeSuccessfulClaudeResult(nativeSession));
          yield* adapter.streamEvents.pipe(
            Stream.filter((event) => event.type === "turn.completed"),
            Stream.runHead,
          );
          const transition = yield* adapter
            .sendTurn({
              threadId: THREAD_ID,
              input: "plan next",
              interactionMode: "plan",
            })
            .pipe(Effect.exit, Effect.forkChild);
          yield* Deferred.await(enteredSetter);
          const pending = canUseTool("Bash", { command: "pwd" }, callbackOptions);
          const requested = yield* adapter.streamEvents.pipe(
            Stream.filter((event) => event.type === "request.opened"),
            Stream.runHead,
          );
          if (requested._tag !== "Some" || requested.value.requestId === undefined)
            return assert.fail("A held transition must require an explicit decision");
          yield* adapter.respondToRequest(
            THREAD_ID,
            ApprovalRequestId.make(requested.value.requestId),
            "decline",
          );
          assert.equal((yield* Effect.promise(() => pending))?.behavior, "deny");

          // Replacement closes the exact old query while its control ACK is held.
          yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "full-access" });
          const replacement = harness.getLastCreateQueryInput()!.options.canUseTool!;
          const replacementQuery = harness.queries[1]!;
          emitWorkflowFixtureInit(
            replacementQuery,
            "2.1.318",
            nativeSession,
            [],
            "bypassPermissions",
          );
          yield* adapter.streamEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "session.configured" && event.raw?.method === "claude/system/init",
            ),
            Stream.runHead,
          );
          yield* Deferred.succeed(releaseSetter, undefined);
          const outcome = yield* Fiber.join(transition);
          assert.equal(outcome._tag, "Failure");
          assert.deepEqual(yield* Effect.promise(() => canUseTool("Bash", {}, callbackOptions)), {
            behavior: "deny",
            message: "Claude session context is unavailable.",
          });
          assert.deepEqual(
            yield* Effect.promise(() => replacement("Bash", { command: "pwd" }, callbackOptions)),
            {
              behavior: "allow",
              updatedInput: { command: "pwd" },
            },
          );
        }).pipe(
          Effect.ensuring(Deferred.succeed(releaseSetter, undefined)),
          Effect.ensuring(Effect.sync(() => setter.mockRestore())),
          Effect.provide(harness.layer),
        );
      }),
  );

  it.effect("fences an older permission intent across delayed model preparation", () =>
    Effect.gen(function* () {
      const enteredModel = yield* Deferred.make<void>();
      const releaseModel = yield* Deferred.make<void>();
      const harness = makeHarness();
      const model = vi
        .spyOn(harness.query, "setModel")
        .mockImplementation(() =>
          Effect.runPromise(
            Deferred.succeed(enteredModel, undefined).pipe(
              Effect.andThen(Deferred.await(releaseModel)),
            ),
          ),
        );
      yield* Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "full-access" });
        yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);
        yield* adapter.sendTurn({
          threadId: THREAD_ID,
          input: "first",
          interactionMode: "default",
        });
        const nativeSession = "71000000-0000-4000-8000-000000000248";
        emitWorkflowFixtureInit(harness.query, "2.1.318", nativeSession, [], "bypassPermissions");
        harness.query.emit(makeSuccessfulClaudeResult(nativeSession));
        yield* adapter.streamEvents.pipe(
          Stream.filter((event) => event.type === "turn.completed"),
          Stream.runHead,
        );
        const old = yield* adapter
          .sendTurn({
            threadId: THREAD_ID,
            input: "older plan",
            interactionMode: "plan",
            modelSelection: createModelSelection(
              ProviderInstanceId.make("claudeAgent"),
              "claude-sonnet-5-5",
            ),
          })
          .pipe(Effect.exit, Effect.forkChild);
        yield* Deferred.await(enteredModel);
        const latest = yield* adapter.sendTurn({
          threadId: THREAD_ID,
          input: "latest bypass",
          interactionMode: "default",
        });
        yield* Deferred.succeed(releaseModel, undefined);
        assert.equal((yield* Fiber.join(old))._tag, "Failure");
        assert.deepEqual(harness.query.setPermissionModeCalls, []);
        assert.equal((yield* adapter.listSessions())[0]?.activeTurnId, latest.turnId);
      }).pipe(
        Effect.ensuring(Deferred.succeed(releaseModel, undefined)),
        Effect.ensuring(Effect.sync(() => model.mockRestore())),
        Effect.provide(harness.layer),
      );
    }),
  );

  it.effect.each<PermissionMode | undefined>([undefined, "default", "bypassPermissions"])(
    "binds a Bypass setter ACK to its intent and newer native observation (%s)",
    (duringMode) =>
      Effect.gen(function* () {
        const enteredSetter = yield* Deferred.make<void>();
        const releaseSetter = yield* Deferred.make<void>();
        const harness = makeHarness();
        const setter = vi
          .spyOn(harness.query, "setPermissionMode")
          .mockImplementation(() =>
            Effect.runPromise(
              Deferred.succeed(enteredSetter, undefined).pipe(
                Effect.andThen(Deferred.await(releaseSetter)),
                Effect.as({ mode: "bypassPermissions" }),
              ),
            ),
          );
        yield* Effect.gen(function* () {
          const adapter = yield* ClaudeAdapter;
          yield* adapter.startSession({
            threadId: THREAD_ID,
            runtimeMode: "full-access",
            interactionMode: "plan",
          });
          yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);
          yield* adapter.sendTurn({ threadId: THREAD_ID, input: "plan", interactionMode: "plan" });
          yield* Stream.take(adapter.streamEvents, 1).pipe(Stream.runDrain);
          const nativeSession = "71000000-0000-4000-8000-000000000246";
          emitWorkflowFixtureInit(harness.query, "2.1.332", nativeSession, [], "plan");
          harness.query.emit(makeSuccessfulClaudeResult(nativeSession));
          yield* adapter.streamEvents.pipe(
            Stream.filter((event) => event.type === "turn.completed"),
            Stream.runHead,
          );
          const transition = yield* adapter
            .sendTurn({ threadId: THREAD_ID, input: "implement", interactionMode: "default" })
            .pipe(Effect.forkChild);
          yield* Deferred.await(enteredSetter);
          if (duringMode !== undefined) {
            harness.query.emit({
              type: "system",
              subtype: "status",
              status: null,
              permissionMode: duringMode,
              session_id: nativeSession,
              uuid: "71000000-0000-4000-8000-000000000247",
            });
            yield* adapter.streamEvents.pipe(
              Stream.filter((event) => event.type === "session.state.changed"),
              Stream.runHead,
            );
          }
          yield* Deferred.succeed(releaseSetter, undefined);
          yield* Fiber.join(transition);
          const controller = new AbortController();
          yield* Effect.addFinalizer(() => Effect.sync(() => controller.abort()));
          const input = { command: "pwd" };
          const permission = harness.getLastCreateQueryInput()!.options.canUseTool!("Bash", input, {
            signal: controller.signal,
            toolUseID: "setter-action",
            requestId: "setter-action-request",
          });
          const outcome = yield* Effect.raceFirst(
            adapter.streamEvents.pipe(
              Stream.filter((event) => event.type === "request.opened"),
              Stream.runHead,
              Effect.map((event) => ({ kind: "requested" as const, event })),
            ),
            Effect.promise(() => permission).pipe(
              Effect.map((result) => ({ kind: "settled" as const, result })),
            ),
          );
          if (duringMode === "default") {
            if (
              outcome.kind !== "requested" ||
              outcome.event._tag !== "Some" ||
              outcome.event.value.requestId === undefined
            )
              return assert.fail("A newer native restriction must survive the setter ACK");
            yield* adapter.respondToRequest(
              THREAD_ID,
              ApprovalRequestId.make(outcome.event.value.requestId),
              "decline",
            );
            assert.equal((yield* Effect.promise(() => permission))?.behavior, "deny");
          } else {
            if (outcome.kind !== "settled")
              return assert.fail("The exact adopted Bypass intent must allow the action");
            assert.deepEqual(outcome.result, { behavior: "allow", updatedInput: input });
          }
        }).pipe(
          Effect.ensuring(Deferred.succeed(releaseSetter, undefined)),
          Effect.ensuring(Effect.sync(() => setter.mockRestore())),
          Effect.provide(harness.layer),
        );
      }),
  );

  it.effect.each<{
    readonly reason: string | undefined;
    readonly decision: "accept" | "decline";
    readonly observedMode?: PermissionMode;
  }>([
    { reason: undefined, decision: "decline" },
    { reason: "Your organization requires approval for this tool", decision: "accept" },
    { reason: undefined, decision: "decline", observedMode: "default" },
    { reason: undefined, decision: "decline", observedMode: "auto" },
    { reason: undefined, decision: "decline", observedMode: "plan" },
  ])(
    "requires a user decision without native Bypass adoption ($decision, $observedMode, $reason)",
    ({ reason, decision, observedMode }) => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          runtimeMode: "full-access",
        });
        yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);
        if (observedMode !== undefined) {
          emitWorkflowFixtureInit(
            harness.query,
            "2.1.318",
            "71000000-0000-4000-8000-000000000242",
            [],
            observedMode,
          );
          yield* adapter.streamEvents.pipe(
            Stream.filter((event) => event.type === "session.configured"),
            Stream.runHead,
          );
        }
        const options = harness.getLastCreateQueryInput()!.options;
        // Requested Bypass alone never authorizes a host-side approval. The
        // native mode is either unknown or explicitly differs from the intent.
        assert.equal(options.permissionMode, "bypassPermissions");
        assert.equal(options.allowDangerouslySkipPermissions, true);
        const controller = new AbortController();
        yield* Effect.addFinalizer(() => Effect.sync(() => controller.abort()));
        const permission = options.canUseTool!(
          "Bash",
          { command: "pwd" },
          {
            signal: controller.signal,
            toolUseID: "native-bypass-tool",
            requestId: "native-bypass-request",
            ...(reason === undefined ? {} : { decisionReason: reason }),
          },
        );
        // Race two actual outcomes, not a timer: the broken host bypass returns
        // allow without ever producing the native request's approval surface.
        const outcome = yield* Effect.raceFirst(
          adapter.streamEvents.pipe(
            Stream.filter((event) => event.type === "request.opened"),
            Stream.runHead,
            Effect.map((event) => ({ kind: "requested" as const, event })),
          ),
          Effect.promise(() => permission).pipe(
            Effect.map((result) => ({ kind: "settled" as const, result })),
          ),
        );
        assert.equal(outcome.kind, "requested");
        if (outcome.kind !== "requested" || outcome.event._tag !== "Some")
          return assert.fail("Expected a pending native approval");
        const requested = outcome.event.value;
        if (requested.type !== "request.opened" || requested.requestId === undefined)
          return assert.fail("Expected the native callback's exact approval identity");
        assert.equal(requested.payload.requestType, "command_execution_approval");
        assert.deepEqual(requested.payload.args, {
          toolName: "Bash",
          input: { command: "pwd" },
          toolUseId: "native-bypass-tool",
        });
        yield* adapter.respondToRequest(
          session.threadId,
          ApprovalRequestId.make(requested.requestId),
          decision,
        );
        const result = yield* Effect.promise(() => permission);
        assert.deepEqual(
          result,
          decision === "accept"
            ? { behavior: "allow", updatedInput: { command: "pwd" } }
            : { behavior: "deny", message: "User declined tool execution." },
        );
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "observes ordered credential expiry only from an independently initialized primary query owner",
    () => {
      const observations: Array<{
        readonly resultIndex: number;
        readonly expiresAt: string | undefined;
        readonly observedAt: string;
      }> = [];
      const owners: Array<() => boolean> = [];
      const retiredWhileCurrent: boolean[] = [];
      const harness = makeHarness({
        onCredentialExpiryOwner: (isCurrent) =>
          Effect.sync(() => {
            owners.push(isCurrent);
            return {
              observe: (observation) =>
                Effect.sync(() => {
                  observations.push(observation);
                }),
              retire: Effect.sync(() => {
                retiredWhileCurrent.push(isCurrent());
              }),
            };
          }),
      });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "full-access" });
        yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);
        yield* adapter.sendTurn({ threadId: THREAD_ID, input: "first" });
        yield* Stream.take(adapter.streamEvents, 1).pipe(Stream.runDrain);
        const nativeSession = "72000000-0000-4000-8000-000000000231";
        const foreignSession = "72000000-0000-4000-8000-000000000232";
        const resetSession = "72000000-0000-4000-8000-000000000234";
        let fenceSession = nativeSession;
        const firstExpiry = "2026-12-01T00:00:00.000Z";
        const nextExpiry = "2026-12-02T00:00:00.000Z";
        // A normal ordered native event fences each received frame. Waiting
        // for an advisory callback would make the old implementation time out
        // instead of exposing the missing observation as an ordinary failure.
        const deliver = (message: SDKMessage) =>
          Effect.gen(function* () {
            const drained = yield* adapter.streamEvents.pipe(
              Stream.filter(
                (event) =>
                  event.type === "session.state.changed" &&
                  event.payload.reason === "session_state_changed:idle",
              ),
              Stream.runHead,
              Effect.forkChild,
            );
            harness.query.emit(message);
            harness.query.emit({
              type: "system",
              subtype: "session_state_changed",
              state: "idle",
              session_id: fenceSession,
              uuid: "72000000-0000-4000-8000-000000000233",
            });
            yield* Fiber.join(drained);
          });
        const result = (resultIndex: number, expiresAt: string | undefined): SDKResultSuccess => ({
          ...makeSuccessfulClaudeResult(nativeSession),
          result_index: resultIndex,
          ...(expiresAt === undefined ? {} : { credential_expires_at: expiresAt }),
        });
        // A result can adopt the ordinary mutable cursor; that is deliberately
        // insufficient to establish the new advisory's independent init owner.
        yield* deliver(result(99, nextExpiry));
        assert.deepEqual(observations, []);
        emitWorkflowFixtureInit(harness.query, "2.1.318", nativeSession);
        yield* adapter.streamEvents.pipe(
          Stream.filter((event) => event.type === "session.configured"),
          Stream.runHead,
        );
        yield* deliver(result(0, firstExpiry));
        assert.deepEqual(
          observations.map(({ resultIndex, expiresAt }) => ({ resultIndex, expiresAt })),
          [{ resultIndex: 0, expiresAt: firstExpiry }],
        );
        assert.equal(owners.length, 1);
        assert.equal(owners[0]!(), true);
        // Legacy/unnumbered, fractional, negative and unsafe indices cannot
        // clear a known advisory or establish an ordering watermark.
        yield* deliver({
          ...makeSuccessfulClaudeResult(nativeSession),
          credential_expires_at: nextExpiry,
        });
        for (const result_index of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
          yield* deliver({ ...result(0, nextExpiry), result_index });
        }
        yield* deliver(result(0, nextExpiry));
        yield* deliver({ ...result(1000, nextExpiry), session_id: foreignSession });
        for (const scope of [
          "parent_tool_use_id",
          "task_id",
          "parent_task_id",
          "run_id",
          "agent_id",
          "subagent_id",
        ]) {
          yield* deliver({
            ...result(1001, nextExpiry),
            [scope]: "child-owner",
          } as unknown as SDKMessage);
        }
        assert.equal(observations.length, 1);
        // Error results carry the same advisory contract; observing a date
        // neither changes the failure nor turns it into a login verdict.
        const { result: _text, ...errorFields } = result(1, nextExpiry);
        yield* deliver({
          ...errorFields,
          subtype: "error_during_execution" as const,
          is_error: true,
          errors: ["Synthetic provider failure"],
        });
        yield* deliver(result(2, undefined));
        const malformed = result(4, "not-an-instant");
        yield* deliver(malformed);
        yield* deliver(result(3, firstExpiry));
        // Repeated same-owner init must not reset result ordering.
        emitWorkflowFixtureInit(harness.query, "2.1.318", nativeSession);
        yield* adapter.streamEvents.pipe(
          Stream.filter((event) => event.type === "session.configured"),
          Stream.runHead,
        );
        yield* deliver(result(3, nextExpiry));
        yield* deliver(result(5, firstExpiry));
        assert.deepEqual(
          observations.map(({ resultIndex, expiresAt }) => ({ resultIndex, expiresAt })),
          [
            { resultIndex: 0, expiresAt: firstExpiry },
            { resultIndex: 1, expiresAt: nextExpiry },
            { resultIndex: 2, expiresAt: undefined },
            { resultIndex: 5, expiresAt: firstExpiry },
          ],
        );
        assert.equal(owners.length, 1);
        // Numbering is process/run-wide. A new conversation init gets a new
        // lease, but /clear must not let an older result number be replayed.
        yield* deliver({
          type: "conversation_reset",
          session_id: nativeSession,
          new_conversation_id: resetSession,
          uuid: "72000000-0000-4000-8000-000000000235",
        });
        fenceSession = resetSession;
        emitWorkflowFixtureInit(harness.query, "2.1.318", resetSession);
        yield* adapter.streamEvents.pipe(
          Stream.filter((event) => event.type === "session.configured"),
          Stream.runHead,
        );
        yield* deliver({ ...result(4, nextExpiry), session_id: resetSession });
        assert.equal(observations.length, 4);
        yield* deliver({ ...result(6, nextExpiry), session_id: resetSession });
        assert.deepEqual(
          observations.map(({ resultIndex, expiresAt }) => ({ resultIndex, expiresAt })),
          [
            { resultIndex: 0, expiresAt: firstExpiry },
            { resultIndex: 1, expiresAt: nextExpiry },
            { resultIndex: 2, expiresAt: undefined },
            { resultIndex: 5, expiresAt: firstExpiry },
            { resultIndex: 6, expiresAt: nextExpiry },
          ],
        );
        assert.equal(owners.length, 2);
        assert.equal(owners[0]!(), false);
        assert.equal(owners[1]!(), true);
        yield* adapter.stopSession(THREAD_ID);
        assert.deepEqual(retiredWhileCurrent, [false, false]);
        assert.equal(owners[0]!(), false);
        assert.equal(harness.createInputs.length, 1);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "does not evaluate malformed expiry slots or let a late old result overwrite a replacement query",
    () =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const closed = yield* Deferred.make<void>();
        const observations: Array<{
          readonly owner: number;
          readonly resultIndex: number;
          readonly expiresAt: string | undefined;
        }> = [];
        const owners: Array<() => boolean> = [];
        const retiredWhileCurrent: boolean[] = [];
        const nativeLogs: unknown[] = [];
        let getterReads = 0;
        let hold = false;
        const isResultLog = Schema.is(
          Schema.Struct({
            event: Schema.Struct({
              method: Schema.Literals([
                "claude/result/success",
                "claude/result/error_during_execution",
              ]),
            }),
          }),
        );
        const harness = makeHarness({
          newQueryPerSession: true,
          onCredentialExpiryOwner: (isCurrent) =>
            Effect.sync(() => {
              const owner = owners.length;
              owners.push(isCurrent);
              return {
                observe: (observation) =>
                  Effect.sync(() => {
                    observations.push({ owner, ...observation });
                  }),
                retire: Effect.sync(() => {
                  retiredWhileCurrent.push(isCurrent());
                }),
              };
            }),
          nativeEventLogger: {
            filePath: "memory://credential-expiry-owner",
            write: (entry) =>
              Effect.sync(() => {
                nativeLogs.push(entry);
              }).pipe(
                Effect.andThen(
                  hold && isResultLog(entry)
                    ? Deferred.succeed(entered, undefined).pipe(
                        Effect.andThen(Deferred.await(release)),
                        Effect.uninterruptible,
                      )
                    : Effect.void,
                ),
              ),
            close: () => Effect.void,
          },
        });
        const originalClose = harness.query.close;
        const observer = vi.spyOn(harness.query, "close").mockImplementation(() => {
          originalClose();
          Effect.runSync(Deferred.succeed(closed, undefined));
        });
        yield* Effect.gen(function* () {
          const adapter = yield* ClaudeAdapter;
          const original = yield* adapter.startSession({
            threadId: THREAD_ID,
            runtimeMode: "full-access",
          });
          yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);
          const nativeSession = "72000000-0000-4000-8000-000000000241";
          const newNative = "72000000-0000-4000-8000-000000000242";
          emitWorkflowFixtureInit(harness.query, "2.1.318", nativeSession);
          yield* adapter.streamEvents.pipe(
            Stream.filter((event) => event.type === "session.configured"),
            Stream.runHead,
          );
          const malformed = Object.defineProperty(
            {
              ...makeSuccessfulClaudeResult(nativeSession),
              result_index: 1,
            },
            "credential_expires_at",
            {
              enumerable: true,
              get: () => {
                getterReads += 1;
                return "2026-12-01T00:00:00.000Z";
              },
            },
          );
          const malformedDrained = yield* adapter.streamEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "session.state.changed" &&
                event.payload.reason === "session_state_changed:idle",
            ),
            Stream.runHead,
            Effect.forkChild,
          );
          harness.query.emit(malformed);
          harness.query.emit({
            type: "system",
            subtype: "session_state_changed",
            state: "idle",
            session_id: nativeSession,
            uuid: "72000000-0000-4000-8000-000000000243",
          });
          yield* Fiber.join(malformedDrained);
          assert.equal(getterReads, 0);
          assert.deepEqual(observations, []);
          yield* adapter.sendTurn({ threadId: THREAD_ID, input: "configuration failure fixture" });
          yield* Stream.take(adapter.streamEvents, 1).pipe(Stream.runDrain);
          hold = true;
          const { result: _text, ...failureFields } = makeSuccessfulClaudeResult(nativeSession);
          harness.query.emit({
            ...failureFields,
            subtype: "error_during_execution" as const,
            is_error: true,
            num_turns: 0,
            errors: ["Invalid retired configuration"],
            startup_failure_reason: "config_file_invalid" as const,
            result_index: 2,
            credential_expires_at: "2026-12-01T00:00:00.000Z",
          });
          yield* Deferred.await(entered);
          hold = false;
          const replacing = yield* adapter
            .startSession({ threadId: THREAD_ID, runtimeMode: "full-access" })
            .pipe(Effect.forkChild);
          yield* Deferred.await(closed);
          if (owners[0]) assert.equal(owners[0](), false);
          yield* Deferred.succeed(release, undefined);
          const replacement = yield* Fiber.join(replacing);
          assert.notEqual(replacement.subagentRuntimeId, original.subagentRuntimeId);
          const query = harness.queries[1]!;
          const retiredEvents = yield* adapter.streamEvents.pipe(
            Stream.takeUntil(
              (event) =>
                event.type === "session.configured" && event.raw?.method === "claude/system/init",
            ),
            Stream.runCollect,
            Effect.forkChild,
          );
          emitWorkflowFixtureInit(query, "2.1.318", newNative);
          const retired = yield* Fiber.join(retiredEvents);
          assert.isFalse(
            retired.some(
              (event) =>
                event.diagnostic &&
                readProviderDiagnosticErrorBody(event.diagnostic.snapshot.json)
                  ?.startupFailureReason === "config_file_invalid",
            ),
          );
          const drained = yield* adapter.streamEvents.pipe(
            Stream.filter((event) => event.type === "turn.completed"),
            Stream.runHead,
            Effect.forkChild,
          );
          query.emit({
            ...makeSuccessfulClaudeResult(newNative),
            result_index: 0,
            credential_expires_at: "2026-12-02T00:00:00.000Z",
          });
          yield* Fiber.join(drained);
          assert.deepEqual(
            observations.map(({ owner, resultIndex, expiresAt }) => ({
              owner,
              resultIndex,
              expiresAt,
            })),
            [{ owner: 1, resultIndex: 0, expiresAt: "2026-12-02T00:00:00.000Z" }],
          );
          assert.equal(owners.length, 2);
          assert.deepEqual(retiredWhileCurrent, [false]);
          assert.isTrue(
            nativeLogs.some(
              Schema.is(
                Schema.Struct({
                  event: Schema.Struct({
                    method: Schema.Literal("claude/result/error_during_execution"),
                    payload: Schema.Struct({ result_index: Schema.Literal(2) }),
                  }),
                }),
              ),
            ),
          );
          assert.notInclude(encodeProviderJsonString(nativeLogs), "credential_expires_at");
        }).pipe(
          // Release the exact held logger before the scoped adapter finalizer
          // joins its native reader, including cancellation and failed asserts.
          Effect.ensuring(Deferred.succeed(release, undefined)),
          Effect.ensuring(Effect.sync(() => observer.mockRestore())),
          Effect.provide(harness.layer),
        );
      }),
  );

  it.effect(
    "reports lost session writes after a successful result without changing that result or exposing native details",
    () => {
      const nativeLogs: unknown[] = [];
      const harness = makeHarness({
        nativeEventLogger: {
          filePath: "memory://session-write-loss",
          write: (entry) =>
            Effect.sync(() => {
              nativeLogs.push(entry);
            }),
          close: () => Effect.void,
        },
      });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "full-access" });
        yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);
        const turn = yield* adapter.sendTurn({ threadId: THREAD_ID, input: "first" });
        yield* Stream.take(adapter.streamEvents, 1).pipe(Stream.runDrain);
        const nativeSession = "72000000-0000-4000-8000-000000000201";
        emitWorkflowFixtureInit(harness.query, "2.1.317", nativeSession, [], "bypassPermissions");
        yield* adapter.streamEvents.pipe(
          Stream.filter((event) => event.type === "session.configured"),
          Stream.runHead,
        );
        const completed = yield* Deferred.make<void>();
        const collected = yield* adapter.streamEvents.pipe(
          Stream.tap((event) =>
            event.type === "turn.completed" ? Deferred.succeed(completed, undefined) : Effect.void,
          ),
          Stream.takeUntil((event) => event.type === "runtime.warning"),
          Stream.runCollect,
          Effect.forkChild,
        );
        harness.query.emit(makeSuccessfulClaudeResult(nativeSession));
        yield* Deferred.await(completed);
        const secret = "private-session-write-error-and-path";
        harness.query.emit(
          Object.assign(makeSessionWriteLoss(nativeSession), {
            error: secret,
            file_path: "/private/" + secret,
            future_detail: secret,
          }),
        );
        const events = yield* Fiber.join(collected);
        const terminals = events.filter((event) => event.type === "turn.completed");
        assert.equal(terminals.length, 1);
        const terminal = terminals[0]!;
        assert.equal(terminal.turnId, turn.turnId);
        assert.equal(terminal.payload.state, "completed");
        const warning = events.find((event) => event.type === "runtime.warning");
        assert.equal(
          warning?.payload.message,
          "Some Claude session data could not be saved. Recent conversation or settings changes may be missing after reconnecting.",
        );
        assert.equal(warning?.turnId, undefined);
        assert.deepEqual(warning?.payload.detail, {
          transcriptLost: true,
          globalConfigLost: true,
          otherLossKindCount: 0,
          transcriptSessionCount: 1,
          diskFull: false,
          quotaExceeded: true,
          otherErrorCode: false,
        });
        const terminalIndex = events.findIndex((event) => event.type === "turn.completed");
        assert.isFalse(
          events
            .slice(terminalIndex + 1)
            .some(
              (event) =>
                event.type === "turn.started" ||
                event.type === "thread.usage-accounting.updated" ||
                event.type === "thread.started" ||
                event.type === "runtime.error",
            ),
        );
        const session = (yield* adapter.listSessions())[0]!;
        assert.equal(session.status, "ready");
        assert.deepEqual(session.resumeCursor, terminal.payload.resumeCursor);
        assert.deepEqual(session.subagentHistoryResumeCursor, { resume: nativeSession });
        assert.equal(harness.createInputs.length, 1);
        assert.equal(harness.query.closeCalls, 0);
        assert.isFalse(encodeProviderJsonString(events).includes(secret));
        assert.isFalse(encodeProviderJsonString(nativeLogs).includes(secret));
        assert.isFalse(
          encodeProviderJsonString(warning).includes("72000000-0000-4000-8000-000000000199"),
        );
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "keeps pre-init, foreign, child and malformed persistence notices outside session identity",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "full-access" });
        yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);
        const nativeSession = "72000000-0000-4000-8000-000000000211";
        const foreignSession = "72000000-0000-4000-8000-000000000212";
        const initialized = yield* adapter.streamEvents.pipe(
          Stream.takeUntil((event) => event.type === "session.configured"),
          Stream.runCollect,
          Effect.forkChild,
        );
        harness.query.emit(makeSessionWriteLoss(foreignSession));
        emitWorkflowFixtureInit(harness.query, "2.1.317", nativeSession, [], "bypassPermissions");
        const initial = yield* Fiber.join(initialized);
        assert.equal(initial.filter((event) => event.type === "runtime.warning").length, 0);
        assert.deepEqual(
          initial
            .filter((event) => event.type === "thread.started")
            .map((event) => event.payload.providerThreadId),
          [nativeSession],
        );
        const checked = yield* adapter.streamEvents.pipe(
          Stream.takeUntil(
            (event) =>
              event.type === "session.state.changed" &&
              event.payload.reason === "session_state_changed:idle",
          ),
          Stream.runCollect,
          Effect.forkChild,
        );
        harness.query.emit(makeSessionWriteLoss(foreignSession));
        harness.query.emit(
          Object.assign(makeSessionWriteLoss(nativeSession), { parent_tool_use_id: "child-tool" }),
        );
        harness.query.emit(
          Object.assign(makeSessionWriteLoss(nativeSession), { task_id: "child-task" }),
        );
        harness.query.emit({ ...makeSessionWriteLoss(nativeSession), lost: [] });
        // A private transcript list still needs an exact finite native shape;
        // malformed slots must not manufacture a public persistence warning.
        for (const transcript_session_ids of [
          [null],
          new Array(1),
          [""],
          new Array(65).fill(nativeSession),
        ]) {
          harness.query.emit({
            ...makeSessionWriteLoss(nativeSession),
            transcript_session_ids,
          } as unknown as SDKMessage);
        }
        harness.query.emit({
          type: "system",
          subtype: "session_state_changed",
          state: "idle",
          session_id: nativeSession,
          uuid: "72000000-0000-4000-8000-000000000213",
        });
        const events = yield* Fiber.join(checked);
        assert.equal(events.filter((event) => event.type === "runtime.warning").length, 0);
        assert.equal(events.filter((event) => event.type === "thread.started").length, 0);
        assert.deepEqual((yield* adapter.listSessions())[0]?.subagentHistoryResumeCursor, {
          resume: nativeSession,
        });
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "retires a held persistence notice before its query replacement publishes warnings",
    () =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const closed = yield* Deferred.make<void>();
        let hold = true;
        const isLossLog = Schema.is(
          Schema.Struct({
            event: Schema.Struct({
              method: Schema.Literal("claude/system/session_writes_lost"),
            }),
          }),
        );
        const harness = makeHarness({
          newQueryPerSession: true,
          nativeEventLogger: {
            filePath: "memory://retired-session-write-loss",
            write: (entry) =>
              hold && isLossLog(entry)
                ? Deferred.succeed(entered, undefined).pipe(
                    Effect.andThen(Deferred.await(release)),
                    Effect.uninterruptible,
                  )
                : Effect.void,
            close: () => Effect.void,
          },
        });
        const originalClose = harness.query.close;
        const observer = vi.spyOn(harness.query, "close").mockImplementation(() => {
          originalClose();
          Effect.runSync(Deferred.succeed(closed, undefined));
        });
        yield* Effect.gen(function* () {
          const adapter = yield* ClaudeAdapter;
          const original = yield* adapter.startSession({
            threadId: THREAD_ID,
            runtimeMode: "full-access",
          });
          yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);
          const oldNative = "72000000-0000-4000-8000-000000000221";
          emitWorkflowFixtureInit(harness.query, "2.1.317", oldNative, [], "bypassPermissions");
          yield* adapter.streamEvents.pipe(
            Stream.filter((event) => event.type === "session.configured"),
            Stream.runHead,
          );
          harness.query.emit(makeSessionWriteLoss(oldNative));
          yield* Deferred.await(entered);
          hold = false;
          const replacing = yield* adapter
            .startSession({ threadId: THREAD_ID, runtimeMode: "full-access" })
            .pipe(Effect.forkChild);
          yield* Deferred.await(closed);
          yield* Deferred.succeed(release, undefined);
          const replacement = yield* Fiber.join(replacing);
          assert.notEqual(replacement.subagentRuntimeId, original.subagentRuntimeId);
          const query = harness.queries[1]!;
          const observed = yield* adapter.streamEvents.pipe(
            Stream.takeUntil(
              (event) =>
                event.type === "session.configured" && event.raw?.method === "claude/system/init",
            ),
            Stream.runCollect,
            Effect.forkChild,
          );
          const newNative = "72000000-0000-4000-8000-000000000222";
          emitWorkflowFixtureInit(query, "2.1.317", newNative, [], "bypassPermissions");
          const events = yield* Fiber.join(observed);
          assert.equal(events.filter((event) => event.type === "runtime.warning").length, 0);
          const warning = yield* adapter.streamEvents.pipe(
            Stream.filter((event) => event.type === "runtime.warning"),
            Stream.runHead,
            Effect.forkChild,
          );
          query.emit(makeSessionWriteLoss(newNative));
          const current = yield* Fiber.join(warning);
          assert.equal(current._tag, "Some");
          if (current._tag === "Some" && current.value.type === "runtime.warning")
            assert.equal(
              current.value.payload.message,
              "Some Claude session data could not be saved. Recent conversation or settings changes may be missing after reconnecting.",
            );
          assert.deepEqual((yield* adapter.listSessions())[0]?.subagentHistoryResumeCursor, {
            resume: newNative,
          });
        }).pipe(
          // The release is installed before acquisition and runs before the
          // scoped adapter finalizer can join its held original SDK reader.
          Effect.ensuring(Deferred.succeed(release, undefined)),
          Effect.ensuring(Effect.sync(() => observer.mockRestore())),
          Effect.provide(harness.layer),
        );
      }),
  );

  it.effect("enforces provider one-time-only approval hints even for older clients", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);
      const canUseTool = harness.getLastCreateQueryInput()?.options.canUseTool;
      assert.ok(canUseTool);
      const permissionPromise = canUseTool(
        "Bash",
        { command: "pwd" },
        {
          signal: new AbortController().signal,
          toolUseID: "sensitive-tool",
          requestId: "sensitive-request",
          defaultToNo: true,
          suppressAlwaysAllowRule: true,
          suggestions: [{ type: "setMode", mode: "bypassPermissions", destination: "session" }],
        },
      );
      const requested = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(requested._tag, "Some");
      if (requested._tag !== "Some" || requested.value.type !== "request.opened") return;
      assert.equal(requested.value.payload.defaultToNo, true);
      assert.equal(requested.value.payload.suppressAlwaysAllowRule, true);
      const requestId = ApprovalRequestId.make(requested.value.requestId!);
      const rejected = yield* adapter
        .respondToRequest(session.threadId, requestId, "acceptForSession")
        .pipe(Effect.flip);
      assert.match(rejected.message, /one-time decision/);
      // Rejection must leave the same request actionable, never silently grant
      // broader rights or force the caller to replay the original tool call.
      yield* adapter.respondToRequest(session.threadId, requestId, "accept");
      const permission = yield* Effect.promise(() => permissionPromise);
      assert.deepEqual(permission, { behavior: "allow", updatedInput: { command: "pwd" } });
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("honors rule-forced Claude approvals even in full-access mode", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);
      emitWorkflowFixtureInit(
        harness.query,
        "2.1.318",
        "71000000-0000-4000-8000-000000000243",
        [],
        "bypassPermissions",
      );
      yield* adapter.streamEvents.pipe(
        Stream.filter((event) => event.type === "session.configured"),
        Stream.runHead,
      );
      const canUseTool = harness.getLastCreateQueryInput()?.options.canUseTool;
      assert.equal(typeof canUseTool, "function");
      if (!canUseTool) {
        return;
      }

      const permissionPromise = canUseTool(
        "Bash",
        { command: "pwd" },
        {
          signal: new AbortController().signal,
          toolUseID: "tool-rule-forced-1",
          requestId: "permission-rule-forced-1",
          matchedAskRule: {
            source: "projectSettings",
            toolName: "Bash",
            ruleContent: "Bash(pwd) private-policy-fragment",
          },
        },
      );

      const requested = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(requested._tag, "Some");
      if (requested._tag !== "Some" || requested.value.type !== "request.opened") {
        return;
      }
      assert.equal(
        requested.value.payload.detail,
        "Permission rule requires confirmation. Bash: pwd",
      );
      assert.deepEqual(requested.value.payload.args, {
        toolName: "Bash",
        input: { command: "pwd" },
        toolUseId: "tool-rule-forced-1",
        matchedAskRule: true,
      });
      assert.deepEqual(requested.value.raw?.payload, {
        toolName: "Bash",
        input: { command: "pwd" },
        matchedAskRule: true,
      });

      const runtimeRequestId = requested.value.requestId;
      assert.equal(typeof runtimeRequestId, "string");
      if (runtimeRequestId === undefined) {
        return;
      }
      yield* adapter.respondToRequest(
        session.threadId,
        ApprovalRequestId.make(runtimeRequestId),
        "accept",
      );
      const resolved = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(resolved._tag, "Some");
      assert.equal(resolved._tag === "Some" ? resolved.value.type : undefined, "request.resolved");

      const permissionResult = yield* Effect.promise(() => permissionPromise);
      assert.equal((permissionResult as PermissionResult).behavior, "allow");
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("surfaces an Auto-mode fallback prompt instead of bypassing the classifier", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
        interactionMode: "auto",
      });

      yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);
      const canUseTool = harness.getLastCreateQueryInput()?.options.canUseTool;
      assert.equal(typeof canUseTool, "function");
      if (!canUseTool) {
        return;
      }

      const permissionPromise = canUseTool(
        "Bash",
        { command: "deploy-production" },
        {
          signal: new AbortController().signal,
          toolUseID: "tool-auto-fallback-1",
          requestId: "permission-auto-fallback-1",
        },
      );
      const requested = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(requested._tag, "Some");
      if (requested._tag !== "Some" || requested.value.type !== "request.opened") {
        return;
      }

      const runtimeRequestId = requested.value.requestId;
      assert.equal(typeof runtimeRequestId, "string");
      if (runtimeRequestId === undefined) {
        return;
      }
      yield* adapter.respondToRequest(
        session.threadId,
        ApprovalRequestId.make(runtimeRequestId),
        "decline",
      );
      yield* Stream.runHead(adapter.streamEvents);

      const permissionResult = yield* Effect.promise(() => permissionPromise);
      assert.equal((permissionResult as PermissionResult).behavior, "deny");
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("classifies Agent tools and read-only Claude tools correctly for approvals", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "approval-required",
      });

      yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);

      const createInput = harness.getLastCreateQueryInput();
      const canUseTool = createInput?.options.canUseTool;
      assert.equal(typeof canUseTool, "function");
      if (!canUseTool) {
        return;
      }

      const agentPermissionPromise = canUseTool(
        "Agent",
        {},
        {
          signal: new AbortController().signal,
          toolUseID: "tool-agent-1",
          requestId: "permission-request-agent-1",
        },
      );

      const agentRequested = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(agentRequested._tag, "Some");
      if (agentRequested._tag !== "Some" || agentRequested.value.type !== "request.opened") {
        return;
      }
      assert.equal(agentRequested.value.payload.requestType, "dynamic_tool_call");

      yield* adapter.respondToRequest(
        session.threadId,
        ApprovalRequestId.make(String(agentRequested.value.requestId)),
        "accept",
      );
      yield* Stream.runHead(adapter.streamEvents);
      yield* Effect.promise(() => agentPermissionPromise);

      const grepPermissionPromise = canUseTool(
        "Grep",
        { pattern: "foo", path: "src" },
        {
          signal: new AbortController().signal,
          toolUseID: "tool-grep-approval-1",
          requestId: "permission-request-grep-1",
        },
      );

      const grepRequested = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(grepRequested._tag, "Some");
      if (grepRequested._tag !== "Some" || grepRequested.value.type !== "request.opened") {
        return;
      }
      assert.equal(grepRequested.value.payload.requestType, "file_read_approval");

      yield* adapter.respondToRequest(
        session.threadId,
        ApprovalRequestId.make(String(grepRequested.value.requestId)),
        "accept",
      );
      yield* Stream.runHead(adapter.streamEvents);
      yield* Effect.promise(() => grepPermissionPromise);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("passes Claude resume ids without SDK checkpoint options for normal follow-ups", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: RESUME_THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        resumeCursor: {
          threadId: "resume-thread-1",
          resume: "550e8400-e29b-41d4-a716-446655440000",
          resumeSessionAt: "assistant-99",
          turnCount: 3,
        },
        runtimeMode: "approval-required",
      });

      assert.equal(session.threadId, RESUME_THREAD_ID);
      assert.deepEqual(session.resumeCursor, {
        threadId: RESUME_THREAD_ID,
        resume: "550e8400-e29b-41d4-a716-446655440000",
        turnCount: 3,
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(createInput?.options.resume, "550e8400-e29b-41d4-a716-446655440000");
      assert.equal(createInput?.options.sessionId, undefined);
      assert.equal(createInput?.options.resumeSessionAt, undefined);
      assert.equal(createInput?.options.permissionMode, "default");
      assert.equal(createInput?.options.allowDangerouslySkipPermissions, undefined);
      const prompt = createInput?.options.systemPrompt;
      if (typeof prompt !== "object" || Array.isArray(prompt) || prompt?.type !== "preset")
        throw new Error("Expected native instructions on the resumed query");
      assert.equal(prompt.preset, "claude_code");
      assert.include(prompt.append!, "<app-context>");
      assert.equal(prompt.snapshot, undefined);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("drops a durable Claude resume cursor when the cwd transcript is missing", () => {
    const homePath = mkdtempSync(path.join(os.tmpdir(), "claude-missing-resume-home-"));
    const cwd = path.join(homePath, "workspace");
    const harness = makeHarness({
      cwd,
      claudeConfig: { homePath },
    });
    return Effect.gen(function* () {
      yield* Effect.addFinalizer(() =>
        Effect.sync(() =>
          rmSync(homePath, {
            recursive: true,
            force: true,
          }),
        ),
      );

      const adapter = yield* ClaudeAdapter;
      const missingSessionId = "550e8400-e29b-41d4-a716-446655440000";

      const session = yield* adapter.startSession({
        threadId: RESUME_THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        title: "Recovered Cafe task",
        cwd,
        resumeCursor: {
          threadId: RESUME_THREAD_ID,
          resume: missingSessionId,
          resumeSessionAt: "assistant-99",
          turnCount: 3,
        },
        runtimeMode: "full-access",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(session.resumeCursor, undefined);
      assert.equal(createInput?.options.resume, undefined);
      assert.equal(createInput?.options.resumeSessionAt, undefined);
      assert.equal(createInput?.options.sessionId, undefined);
      assert.equal(createInput?.options.title, "Recovered Cafe task");
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "repairs a corrupted Claude resume session id from the stored assistant checkpoint",
    () => {
      const homePath = mkdtempSync(path.join(os.tmpdir(), "claude-repair-resume-home-"));
      const cwd = path.join(homePath, "workspace");
      const staleSessionId = "550e8400-e29b-41d4-a716-446655440000";
      const repairedSessionId = "550e8400-e29b-41d4-a716-446655440001";
      const assistantUuid = "assistant-99";
      const projectDirectory = claudeProjectDirectoryForTest(homePath, cwd);
      mkdirSync(projectDirectory, { recursive: true });
      writeFileSync(
        path.join(projectDirectory, `${repairedSessionId}.jsonl`),
        `${JSON.stringify({
          type: "assistant",
          uuid: assistantUuid,
          session_id: repairedSessionId,
        })}\n`,
      );

      const harness = makeHarness({
        cwd,
        claudeConfig: { homePath },
      });
      return Effect.gen(function* () {
        yield* Effect.addFinalizer(() =>
          Effect.sync(() =>
            rmSync(homePath, {
              recursive: true,
              force: true,
            }),
          ),
        );

        const adapter = yield* ClaudeAdapter;

        const session = yield* adapter.startSession({
          threadId: RESUME_THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          cwd,
          resumeCursor: {
            threadId: RESUME_THREAD_ID,
            resume: staleSessionId,
            resumeSessionAt: assistantUuid,
            turnCount: 3,
          },
          runtimeMode: "full-access",
        });

        const createInput = harness.getLastCreateQueryInput();
        assert.deepEqual(session.resumeCursor, {
          threadId: RESUME_THREAD_ID,
          resume: repairedSessionId,
          turnCount: 3,
        });
        assert.equal(createInput?.options.resume, repairedSessionId);
        assert.equal(createInput?.options.resumeSessionAt, undefined);
        assert.equal(createInput?.options.sessionId, undefined);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("passes a durable Claude resume cursor when the cwd transcript exists", () => {
    const homePath = mkdtempSync(path.join(os.tmpdir(), "claude-present-resume-home-"));
    const cwd = path.join(homePath, "workspace");
    const sessionId = "550e8400-e29b-41d4-a716-446655440000";
    const projectDirectory = claudeProjectDirectoryForTest(homePath, cwd);
    mkdirSync(projectDirectory, { recursive: true });
    writeFileSync(path.join(projectDirectory, `${sessionId}.jsonl`), "{}\n");

    const harness = makeHarness({
      cwd,
      claudeConfig: { homePath },
    });
    return Effect.gen(function* () {
      yield* Effect.addFinalizer(() =>
        Effect.sync(() =>
          rmSync(homePath, {
            recursive: true,
            force: true,
          }),
        ),
      );

      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: RESUME_THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        title: "Do not replace the persisted native title",
        cwd,
        resumeCursor: {
          threadId: RESUME_THREAD_ID,
          resume: sessionId,
          resumeSessionAt: "assistant-99",
          turnCount: 3,
        },
        runtimeMode: "full-access",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.deepEqual(session.resumeCursor, {
        threadId: RESUME_THREAD_ID,
        resume: sessionId,
        turnCount: 3,
      });
      assert.equal(createInput?.options.resume, sessionId);
      assert.equal(createInput?.options.resumeSessionAt, undefined);
      assert.equal(createInput?.options.sessionId, undefined);
      assert.equal(createInput?.options.title, undefined);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "forks exact selected Claude messages inclusively after restart without changing the source",
    () => {
      const homePath = mkdtempSync(path.join(os.tmpdir(), "claude-selected-fork-"));
      const cwd = path.join(homePath, "workspace");
      const sessionId = "76000000-0000-4000-8000-000000000001";
      const ids = Array.from(
        { length: 5 },
        (_, index) => `76000000-0000-4000-8000-00000000000${index + 2}`,
      );
      const turnIds = [ids[0]!, ids[0]!, ids[0]!, ids[3]!, ids[3]!];
      const entries = ids.map((uuid, index) => ({
        type: index === 0 || index === 3 ? "user" : "assistant",
        uuid,
        parentUuid: ids[index - 1] ?? null,
        sessionId,
        isSidechain: false,
        message:
          index === 0 || index === 3
            ? { role: "user", content: `prompt ${index}` }
            : { role: "assistant", content: [{ type: "text", text: `answer block ${index}` }] },
      }));
      const directory = claudeProjectDirectoryForTest(homePath, cwd);
      mkdirSync(directory, { recursive: true });
      const sourcePath = path.join(directory, `${sessionId}.jsonl`);
      const sourceBytes = entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
      writeFileSync(sourcePath, sourceBytes, { mode: 0o600 });
      const forkMessageIds = Object.fromEntries(
        ids.map((nativeId, index) => [
          `selected-message-${index}`,
          { nativeId, turnId: turnIds[index], turnCount: index < 3 ? 1 : 2 },
        ]),
      );
      const harness = makeHarness({
        newQueryPerSession: true,
        environment: {},
        cwd,
        claudeConfig: { homePath },
        forkNativeSession: forkClaudeSdkSession,
      });
      return Effect.gen(function* () {
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => rmSync(homePath, { recursive: true, force: true })),
        );
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: RESUME_THREAD_ID,
          cwd,
          runtimeMode: "full-access",
          resumeCursor: {
            threadId: RESUME_THREAD_ID,
            resume: sessionId,
            turnCount: 2,
            forkMessageIds,
          },
        });
        for (const selectedIndex of [0, 2, 4]) {
          const targetThreadId = ThreadId.make(`selected-target-${selectedIndex}`);
          const cutoff = {
            sourceMessageId: MessageId.make(`selected-message-${selectedIndex}`),
            turnId: TurnId.make(turnIds[selectedIndex]!),
            retainedTurnCount: selectedIndex < 3 ? 1 : 2,
            includesCompleteTurn: selectedIndex === 2 || selectedIndex === 4,
          };
          const createInputsBefore = harness.createInputs.length;
          const fork = yield* adapter.forkSession!({
            operationId: `selected-fork-${selectedIndex}`,
            sourceThreadId: RESUME_THREAD_ID,
            targetThreadId,
            title: "Selected branch",
            messageCutoff: cutoff,
            sourceMessageIds: ids
              .map((_, index) => MessageId.make(`selected-message-${index}`))
              .reverse(),
          });
          const cursor = fork.resumeCursor as {
            resume: string;
            turnCount: number;
            forkMessageIds: Record<string, { nativeId: string; turnId: string }>;
          };
          assert.equal(cursor.turnCount, cutoff.retainedTurnCount);
          assert.deepEqual(fork.messageCutoff, cutoff);
          assert.deepEqual(
            new Set(fork.retainedMessageIds),
            new Set(ids.slice(0, selectedIndex + 1).map((_, index) => `selected-message-${index}`)),
          );
          assert.equal(readFileSync(sourcePath, "utf8"), sourceBytes);
          const copied = readFileSync(path.join(directory, `${cursor.resume}.jsonl`), "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as SessionStoreEntry);
          assert.deepEqual(
            copied
              .filter((entry) => entry.type === "user" || entry.type === "assistant")
              .map((entry) => (entry.forkedFrom as { messageUuid: string }).messageUuid),
            ids.slice(0, selectedIndex + 1),
          );
          assert.equal(
            copied.some((entry) => entry.type === "cost-state"),
            false,
          );
          assert.equal(harness.query.closeCalls, 0);
          assert.equal(harness.query.interruptCalls.length, 0);
          assert.equal(harness.createInputs.length, createInputsBefore);
          yield* adapter.startSession({
            threadId: targetThreadId,
            cwd,
            runtimeMode: "full-access",
            resumeCursor: cursor,
          });
          const second = yield* adapter.forkSession!({
            operationId: `selected-fork-again-${selectedIndex}`,
            sourceThreadId: targetThreadId,
            targetThreadId: ThreadId.make(`selected-target-again-${selectedIndex}`),
            title: "Second branch",
            messageCutoff: {
              ...cutoff,
              sourceMessageId: MessageId.make(`copy:${targetThreadId}:${cutoff.sourceMessageId}`),
              turnId: TurnId.make(`copy:${targetThreadId}:${cutoff.turnId}`),
            },
            sourceMessageIds: fork.retainedMessageIds!.map((id) =>
              MessageId.make(`copy:${targetThreadId}:${id}`),
            ),
          });
          assert.notEqual((second.resumeCursor as { resume: string }).resume, cursor.resume);
          assert.equal(readFileSync(sourcePath, "utf8"), sourceBytes);
          if (selectedIndex === 2) {
            const wholeThreadId = ThreadId.make("whole-then-selected");
            const whole = yield* adapter.forkSession!({
              operationId: "whole-before-selected",
              sourceThreadId: RESUME_THREAD_ID,
              targetThreadId: wholeThreadId,
              title: "Whole branch",
            });
            yield* adapter.startSession({
              threadId: wholeThreadId,
              cwd,
              runtimeMode: "full-access",
              resumeCursor: whole.resumeCursor,
            });
            const selectedAfterWhole = yield* adapter.forkSession!({
              operationId: "selected-after-whole",
              sourceThreadId: wholeThreadId,
              targetThreadId: ThreadId.make("selected-after-whole"),
              title: "Selected after whole fork",
              messageCutoff: {
                ...cutoff,
                sourceMessageId: MessageId.make(`copy:${wholeThreadId}:${cutoff.sourceMessageId}`),
                turnId: TurnId.make(`copy:${wholeThreadId}:${cutoff.turnId}`),
              },
              sourceMessageIds: ids.map((_, index) =>
                MessageId.make(`copy:${wholeThreadId}:selected-message-${index}`),
              ),
            });
            assert.equal(selectedAfterWhole.retainedMessageIds?.length, 3);
            assert.equal(readFileSync(sourcePath, "utf8"), sourceBytes);
          }
        }
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "refuses selected Claude forks for unmapped, wrong-turn, compacted, active and moving sources",
    () => {
      const homePath = mkdtempSync(path.join(os.tmpdir(), "claude-selected-fork-refusal-"));
      const cwd = path.join(homePath, "workspace");
      const sessionId = "77000000-0000-4000-8000-000000000001";
      const nativeId = "77000000-0000-4000-8000-000000000002";
      const directory = claudeProjectDirectoryForTest(homePath, cwd);
      mkdirSync(directory, { recursive: true });
      const sourcePath = path.join(directory, `${sessionId}.jsonl`);
      const bytes =
        JSON.stringify({
          type: "user",
          uuid: nativeId,
          parentUuid: null,
          sessionId,
          isSidechain: false,
          message: { role: "user", content: "retained source" },
        }) + "\n";
      writeFileSync(sourcePath, bytes, { mode: 0o600 });
      let nativeCalls = 0;
      const harness = makeHarness({
        environment: {},
        cwd,
        claudeConfig: { homePath },
        forkNativeSession: async (id, options) => {
          nativeCalls += 1;
          // A background writer waking between admission and publication must
          // invalidate the snapshot, without interrupting its source query.
          writeFileSync(
            sourcePath,
            bytes + JSON.stringify({ type: "system", subtype: "notification" }) + "\n",
          );
          return forkClaudeSdkSession(id, options);
        },
      });
      return Effect.gen(function* () {
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => rmSync(homePath, { recursive: true, force: true })),
        );
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({
          threadId: RESUME_THREAD_ID,
          cwd,
          runtimeMode: "full-access",
          resumeCursor: {
            threadId: RESUME_THREAD_ID,
            resume: sessionId,
            turnCount: 1,
            forkMessageIds: {
              exact: { nativeId, turnId: nativeId, turnCount: 1 },
              compacted: {
                nativeId: "77000000-0000-4000-8000-000000000099",
                turnId: nativeId,
                turnCount: 1,
              },
            },
          },
        });
        for (const [messageId, turnId] of [
          ["unmapped", nativeId],
          ["exact", "wrong-turn"],
          ["compacted", nativeId],
          ["exact", nativeId],
        ]) {
          const result = yield* adapter.forkSession!({
            operationId: `refuse-${messageId}-${turnId}`,
            sourceThreadId: RESUME_THREAD_ID,
            targetThreadId: ThreadId.make("selected-refused"),
            title: "Refused",
            sourceMessageIds: [MessageId.make(messageId!)],
            messageCutoff: {
              sourceMessageId: MessageId.make(messageId!),
              turnId: TurnId.make(turnId!),
              retainedTurnCount: 1,
              includesCompleteTurn: false,
            },
          }).pipe(Effect.flip);
          assert.equal(result._tag, "ProviderAdapterValidationError");
        }
        assert.equal(nativeCalls, 1);
        assert.equal(harness.query.closeCalls, 0);
        assert.equal(harness.query.interruptCalls.length, 0);
        const started = yield* adapter.streamEvents.pipe(
          Stream.filter((event) => event.type === "task.started"),
          Stream.runHead,
          Effect.forkChild,
        );
        harness.query.emit({
          type: "system",
          subtype: "task_started",
          task_id: "late-fork-child",
          tool_use_id: "late-fork-tool",
          task_type: "local_agent",
          description: "Still working",
          session_id: sessionId,
          uuid: "77000000-0000-4000-8000-000000000098",
        } as unknown as SDKMessage);
        yield* Fiber.join(started);
        const active = yield* adapter.forkSession!({
          operationId: "active-child-refusal",
          sourceThreadId: RESUME_THREAD_ID,
          targetThreadId: ThreadId.make("active-refused"),
          title: "Refused",
          sourceMessageIds: [MessageId.make("exact")],
          messageCutoff: {
            sourceMessageId: MessageId.make("exact"),
            turnId: TurnId.make(nativeId),
            retainedTurnCount: 1,
            includesCompleteTurn: false,
          },
        }).pipe(Effect.flip);
        assert.equal(active._tag, "ProviderAdapterValidationError");
        assert.equal(nativeCalls, 1);
        assert.equal(harness.query.closeCalls, 0);
        assert.equal(harness.query.interruptCalls.length, 0);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "persists distinct native wrapper cutoffs for multiple assistant blocks in one Cafe turn",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "full-access" });
        const turn = yield* adapter.sendTurn({
          threadId: THREAD_ID,
          messageId: MessageId.make("mapped-user"),
          input: "hello",
        });
        const completedFiber = yield* adapter.streamEvents.pipe(
          Stream.filter((event) => event.type === "turn.completed"),
          Stream.runHead,
          Effect.forkChild,
        );
        const sessionId = "78000000-0000-4000-8000-000000000001";
        const nativeIds = [
          "78000000-0000-4000-8000-000000000002",
          "78000000-0000-4000-8000-000000000003",
        ];
        for (const [index, uuid] of nativeIds.entries())
          harness.query.emit({
            type: "assistant",
            session_id: sessionId,
            uuid,
            parent_tool_use_id: null,
            message: {
              id: "one-shared-native-api-message",
              content: [{ type: "text", text: `separate block ${index}` }],
            },
          } as unknown as SDKMessage);
        harness.query.emit({
          type: "result",
          subtype: "success",
          is_error: false,
          errors: [],
          session_id: sessionId,
          uuid: "78000000-0000-4000-8000-000000000004",
        } as unknown as SDKMessage);
        const completed = yield* Fiber.join(completedFiber);
        assert.equal(completed._tag, "Some");
        if (completed._tag !== "Some" || completed.value.type !== "turn.completed") return;
        const cursor = (
          completed.value.payload as unknown as {
            resumeCursor: {
              forkMessageIds: Record<
                string,
                { nativeId: string; turnId: string; turnCount: number }
              >;
            };
          }
        ).resumeCursor;
        assert.deepEqual(cursor.forkMessageIds["mapped-user"], {
          nativeId: turn.turnId,
          turnId: turn.turnId,
          turnCount: 1,
        });
        const assistants = Object.entries(cursor.forkMessageIds).filter(([key]) =>
          key.startsWith("assistant:"),
        );
        assert.equal(assistants.length, 2);
        assert.deepEqual(
          assistants.map(([, value]) => value.nativeId),
          nativeIds,
        );
        assert.isTrue(assistants.every(([, value]) => value.turnId === turn.turnId));
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect("forks and deletes a same-workspace Claude transcript through the SDK store", () => {
    const homePath = mkdtempSync(path.join(os.tmpdir(), "claude-native-fork-home-"));
    const cwd = path.join(homePath, "workspace");
    const sourceSessionId = "550e8400-e29b-41d4-a716-446655440010";
    const targetSessionId = "550e8400-e29b-41d4-a716-446655440011";
    const projectKey = claudeProjectDirectoryName(path, cwd);
    const projectDirectory = claudeProjectDirectoryForTest(homePath, cwd);
    const sourcePath = path.join(projectDirectory, `${sourceSessionId}.jsonl`);
    const targetPath = path.join(projectDirectory, `${targetSessionId}.jsonl`);
    mkdirSync(projectDirectory, { recursive: true });
    writeFileSync(
      sourcePath,
      `${JSON.stringify({ type: "user", uuid: "550e8400-e29b-41d4-a716-446655440012" })}\n`,
      { mode: 0o600 },
    );

    let observedTitle: string | undefined;
    const harness = makeHarness({
      newQueryPerSession: true,
      environment: {},
      cwd,
      claudeConfig: { homePath },
      forkNativeSession: async (sessionId, options) => {
        assert.equal(sessionId, sourceSessionId);
        assert.equal(options.dir, cwd);
        observedTitle = options.title;
        const store = options.sessionStore;
        assert.isDefined(store);
        const entries = await store.load({ projectKey, sessionId: sourceSessionId });
        assert.isNotNull(entries);
        await store.append({ projectKey, sessionId: targetSessionId }, entries ?? []);
        return { sessionId: targetSessionId };
      },
      deleteNativeSession: async (sessionId, options) => {
        assert.equal(sessionId, targetSessionId);
        const store = options.sessionStore;
        assert.isDefined(store);
        await store.delete?.({ projectKey, sessionId });
      },
    });
    return Effect.gen(function* () {
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => rmSync(homePath, { recursive: true, force: true })),
      );
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: RESUME_THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        cwd,
        resumeCursor: {
          threadId: RESUME_THREAD_ID,
          resume: sourceSessionId,
          turnCount: 3,
        },
        maxConcurrentSubagents: 7,
        runtimeMode: "full-access",
      });

      const fork = yield* adapter.forkSession!({
        operationId: "cmd-native-claude-fork",
        sourceThreadId: RESUME_THREAD_ID,
        targetThreadId: ThreadId.make("thread-claude-fork-target"),
        title: "Native Claude fork",
      });
      assert.equal(observedTitle, "Native Claude fork");
      assert.equal(fork.maxConcurrentSubagents, 7);
      const forkResumed = yield* adapter.startSession({
        threadId: fork.targetThreadId,
        cwd,
        runtimeMode: "full-access",
        resumeCursor: fork.resumeCursor,
        maxConcurrentSubagents: fork.maxConcurrentSubagents,
      });
      assert.equal(forkResumed.maxConcurrentSubagents, 7);
      assert.equal(harness.createInputs[1]?.options.resume, targetSessionId);
      assert.equal(harness.createInputs[1]?.options.env?.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS, "7");
      assert.equal(harness.createInputs[0]?.options.env?.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS, "7");
      const publication = (
        fork.resumeCursor as {
          forkPublication: { configurationDirectory: string; commitment: string };
        }
      ).forkPublication;
      assert.match(publication.commitment, /^[a-f0-9]{64}$/);
      assert.deepEqual(fork.resumeCursor, {
        threadId: ThreadId.make("thread-claude-fork-target"),
        resume: targetSessionId,
        turnCount: 3,
        forkPublication: publication,
      });
      assert.equal(existsSync(targetPath), true);
      if (process.platform !== "win32") {
        assert.equal(statSync(targetPath).mode & 0o777, 0o600);
      }

      assert.equal((yield* adapter.discardSessionFork!(fork).pipe(Effect.result))._tag, "Failure");
      assert.equal(existsSync(targetPath), true);
      yield* adapter.stopSession(fork.targetThreadId);
      yield* adapter.discardSessionFork!(fork);
      assert.equal(existsSync(targetPath), false);
      assert.equal(existsSync(sourcePath), true);
    }).pipe(Effect.provide(harness.layer));
  });

  for (const replacement of ["file", "namespace", "profile"] as const) {
    it.effect(
      `preserves a Claude fork when its compensation ${replacement} identity changes`,
      () => {
        const root = mkdtempSync(path.join(os.tmpdir(), "claude-fork-compensation-"));
        const homePath = path.join(root, "original-profile");
        const cwd = path.join(root, "workspace");
        const sourceSessionId = "59000000-0000-4000-8000-000000000001";
        const targetSessionId = "59000000-0000-4000-8000-000000000002";
        const projectKey = claudeProjectDirectoryName(path, cwd);
        const directory = claudeProjectDirectoryForTest(homePath, cwd);
        const targetPath = path.join(directory, `${targetSessionId}.jsonl`);
        const sourcePath = path.join(directory, `${sourceSessionId}.jsonl`);
        const contents = `${JSON.stringify({ type: "user", uuid: "59000000-0000-4000-8000-000000000003" })}\n`;
        mkdirSync(directory, { recursive: true });
        writeFileSync(sourcePath, contents, { mode: 0o600 });
        const deleteNativeSession: NonNullable<
          ClaudeAdapterLiveOptions["deleteNativeSession"]
        > = async (sessionId, options) => {
          const store = options.sessionStore;
          assert.isDefined(store);
          await store.delete!({ projectKey, sessionId });
        };
        const harness = makeHarness({
          environment: {},
          cwd,
          claudeConfig: { homePath },
          deleteNativeSession,
          forkNativeSession: async (_sessionId, options) => {
            const store = options.sessionStore;
            assert.isDefined(store);
            await store.append(
              { projectKey, sessionId: targetSessionId },
              (await store.load({ projectKey, sessionId: sourceSessionId }))!,
            );
            return { sessionId: targetSessionId };
          },
        });
        return Effect.gen(function* () {
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => rmSync(root, { recursive: true, force: true })),
          );
          const adapter = yield* ClaudeAdapter;
          yield* adapter.startSession({
            threadId: RESUME_THREAD_ID,
            cwd,
            runtimeMode: "full-access",
            resumeCursor: { resume: sourceSessionId, turnCount: 1 },
          });
          const fork = yield* adapter.forkSession!({
            operationId: `cleanup-${replacement}`,
            sourceThreadId: RESUME_THREAD_ID,
            targetThreadId: ThreadId.make("cleanup-target"),
            title: "Cleanup fixture",
          });
          let preservedPath = targetPath;
          if (replacement === "namespace") {
            renameSync(directory, `${directory}-original`);
            mkdirSync(directory);
            writeFileSync(targetPath, contents, { mode: 0o600 });
          } else if (replacement === "file") {
            renameSync(targetPath, `${targetPath}.original`);
            writeFileSync(targetPath, contents, { mode: 0o600 });
          }
          const result =
            replacement === "profile"
              ? yield* Effect.gen(function* () {
                  const otherHome = path.join(root, "replacement-profile");
                  const otherDirectory = claudeProjectDirectoryForTest(otherHome, cwd);
                  mkdirSync(otherDirectory, { recursive: true });
                  preservedPath = path.join(otherDirectory, `${targetSessionId}.jsonl`);
                  writeFileSync(preservedPath, contents, { mode: 0o600 });
                  const replacementHarness = makeHarness({
                    environment: {},
                    cwd,
                    claudeConfig: { homePath: otherHome },
                    deleteNativeSession,
                  });
                  return yield* Effect.gen(function* () {
                    return yield* (yield* ClaudeAdapter).discardSessionFork!(fork).pipe(
                      Effect.result,
                    );
                  }).pipe(Effect.provide(replacementHarness.layer));
                })
              : yield* adapter.discardSessionFork!(fork).pipe(Effect.result);
          assert.equal(result._tag, "Failure");
          assert.equal(readFileSync(preservedPath, "utf8"), contents);
          assert.equal(
            readFileSync(
              replacement === "namespace"
                ? path.join(`${directory}-original`, `${sourceSessionId}.jsonl`)
                : sourcePath,
              "utf8",
            ),
            contents,
          );
        }).pipe(Effect.provide(harness.layer));
      },
    );
  }

  it.effect("refuses to overwrite a symlinked Claude fork transcript", () => {
    const homePath = mkdtempSync(path.join(os.tmpdir(), "claude-native-fork-symlink-home-"));
    const cwd = path.join(homePath, "workspace");
    const sourceSessionId = "550e8400-e29b-41d4-a716-446655440020";
    const targetSessionId = "550e8400-e29b-41d4-a716-446655440021";
    const projectKey = claudeProjectDirectoryName(path, cwd);
    const projectDirectory = claudeProjectDirectoryForTest(homePath, cwd);
    const sourcePath = path.join(projectDirectory, `${sourceSessionId}.jsonl`);
    const targetPath = path.join(projectDirectory, `${targetSessionId}.jsonl`);
    const victimPath = path.join(homePath, "victim.txt");
    mkdirSync(projectDirectory, { recursive: true });
    writeFileSync(sourcePath, `${JSON.stringify({ type: "user" })}\n`, { mode: 0o600 });
    writeFileSync(victimPath, "do not overwrite");
    try {
      symlinkSync(victimPath, targetPath);
    } catch (cause) {
      if (
        process.platform === "win32" &&
        cause instanceof Error &&
        "code" in cause &&
        cause.code === "EPERM"
      ) {
        rmSync(homePath, { recursive: true, force: true });
        return Effect.void;
      }
      throw cause;
    }

    const harness = makeHarness({
      cwd,
      claudeConfig: { homePath },
      forkNativeSession: async (sessionId, options) => {
        const store = options.sessionStore;
        assert.isDefined(store);
        const entries = await store.load({ projectKey, sessionId });
        await store.append({ projectKey, sessionId: targetSessionId }, entries ?? []);
        return { sessionId: targetSessionId };
      },
    });
    return Effect.gen(function* () {
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => rmSync(homePath, { recursive: true, force: true })),
      );
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: RESUME_THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        cwd,
        resumeCursor: {
          threadId: RESUME_THREAD_ID,
          resume: sourceSessionId,
          turnCount: 1,
        },
        runtimeMode: "full-access",
      });

      const result = yield* adapter.forkSession!({
        operationId: "cmd-symlink-claude-fork",
        sourceThreadId: RESUME_THREAD_ID,
        targetThreadId: ThreadId.make("thread-claude-symlink-fork-target"),
        title: "Unsafe target",
      }).pipe(Effect.result);
      assert.equal(result._tag, "Failure");
      assert.equal(readFileSync(victimPath, "utf8"), "do not overwrite");
      assert.equal(existsSync(sourcePath), true);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("emits Claude process stderr diagnostics as runtime warnings", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const warningFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) => event.type === "runtime.warning" && event.raw?.method === "process/stderr",
      ).pipe(Stream.runHead, Effect.forkChild);

      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      const stderr = harness.getLastCreateQueryInput()?.options.stderr;
      assert.equal(typeof stderr, "function");
      if (typeof stderr !== "function") {
        return;
      }
      stderr("[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=tool_use\n");
      yield* Effect.yieldNow;
      stderr("\u001B[31mWARN slow stream path\u001B[0m\n");

      const warning = yield* Fiber.join(warningFiber);
      assert.equal(warning._tag, "Some");
      if (warning._tag !== "Some" || warning.value.type !== "runtime.warning") {
        return;
      }
      assert.equal(warning.value.payload.message, "Claude process stderr.");
      assert.equal(warning.value.raw?.source, "claude.sdk.message");
      assert.equal(warning.value.raw?.method, "process/stderr");
      const detail = warning.value.payload.detail as { readonly line?: string } | undefined;
      assert.equal(detail?.line, "WARN slow stream path");
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("emits Claude turn-start diagnostics when the SDK stream stays silent", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const warningFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) =>
          event.type === "runtime.warning" &&
          event.raw?.method === "claude.turnStart/noSdkMessageYet",
      ).pipe(Stream.runHead, Effect.forkChild);

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      yield* Effect.yieldNow;
      yield* TestClock.adjust("2 seconds");
      yield* Effect.yieldNow;

      const warning = yield* Fiber.join(warningFiber);
      assert.equal(warning._tag, "Some");
      if (warning._tag !== "Some" || warning.value.type !== "runtime.warning") {
        return;
      }
      assert.equal(warning.value.raw?.source, "claude.sdk.message");
      assert.equal(warning.value.raw?.method, "claude.turnStart/noSdkMessageYet");
      const detail = warning.value.payload.detail as
        | {
            readonly sdkMessageCount?: number;
            readonly promptTextBytes?: number;
            readonly promptAttachmentCount?: number;
          }
        | undefined;
      assert.equal(detail?.sdkMessageCount, 0);
      assert.equal(detail?.promptTextBytes, 5);
      assert.equal(detail?.promptAttachmentCount, 0);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("preserves durable resume ids across Claude resume hooks", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const durableSessionId = "550e8400-e29b-41d4-a716-446655440000";
      const transientHookSessionId = "7368d0c7-40a3-4d8a-bcc1-ac80c49f2719";

      const runtimeEventsFiber = yield* Stream.take(adapter.streamEvents, 7).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      yield* adapter.startSession({
        threadId: RESUME_THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        resumeCursor: {
          threadId: RESUME_THREAD_ID,
          resume: durableSessionId,
          resumeSessionAt: "assistant-99",
          turnCount: 3,
        },
        runtimeMode: "full-access",
      });

      harness.query.emit({
        type: "system",
        subtype: "hook_started",
        hook_id: "resume-hook-1",
        hook_name: "SessionStart:resume",
        hook_event: "SessionStart",
        session_id: transientHookSessionId,
        uuid: "resume-hook-started",
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "system",
        subtype: "hook_response",
        hook_id: "resume-hook-1",
        hook_name: "SessionStart:resume",
        hook_event: "SessionStart",
        output: "",
        stdout: "",
        stderr: "",
        outcome: "success",
        session_id: transientHookSessionId,
        uuid: "resume-hook-response",
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "system",
        subtype: "init",
        apiKeySource: "none",
        claude_code_version: "test",
        cwd: "/tmp/claude-adapter-test",
        tools: [],
        mcp_servers: [],
        model: "claude-sonnet-4-5",
        permissionMode: "bypassPermissions",
        slash_commands: [],
        output_style: "default",
        skills: [],
        plugins: [],
        session_id: durableSessionId,
        uuid: "resume-init",
      } as unknown as SDKMessage);

      const runtimeEvents = Array.from(yield* Fiber.join(runtimeEventsFiber));
      const threadStartedEvents = runtimeEvents.filter((event) => event.type === "thread.started");
      assert.equal(threadStartedEvents.length, 1);
      const threadStarted = threadStartedEvents[0];
      assert.equal(threadStarted?.type, "thread.started");
      if (threadStarted?.type === "thread.started") {
        assert.deepEqual(threadStarted.payload, {
          providerThreadId: durableSessionId,
        });
      }

      const activeSessions = yield* adapter.listSessions();
      const resumeCursor = activeSessions[0]?.resumeCursor as
        | {
            readonly resume?: string;
          }
        | undefined;
      assert.equal(resumeCursor?.resume, durableSessionId);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("does not replace a durable Claude resume id with a zero-turn failed session", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const durableSessionId = "550e8400-e29b-41d4-a716-446655440000";
      const failedSessionId = "7368d0c7-40a3-4d8a-bcc1-ac80c49f2719";

      const session = yield* adapter.startSession({
        threadId: RESUME_THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        resumeCursor: {
          threadId: RESUME_THREAD_ID,
          resume: durableSessionId,
          turnCount: 3,
        },
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      const completedFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) => event.type === "turn.completed",
      ).pipe(Stream.runHead, Effect.forkChild);

      harness.query.emit({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        errors: ["No message found with message.uuid of: assistant-99"],
        session_id: failedSessionId,
        uuid: "failed-result",
        num_turns: 0,
      } as unknown as SDKMessage);

      const completed = yield* Fiber.join(completedFiber);
      assert.equal(completed._tag, "Some");
      if (completed._tag !== "Some" || completed.value.type !== "turn.completed") {
        return;
      }
      const payload = completed.value.payload as {
        readonly resumeCursor?: {
          readonly resume?: string;
          readonly turnCount?: number;
        };
      };
      assert.equal(payload.resumeCursor?.resume, durableSessionId);
      assert.equal(payload.resumeCursor?.turnCount, 3);

      const activeSessions = yield* adapter.listSessions();
      const resumeCursor = activeSessions[0]?.resumeCursor as
        | {
            readonly resume?: string;
            readonly turnCount?: number;
          }
        | undefined;
      assert.equal(resumeCursor?.resume, durableSessionId);
      assert.equal(resumeCursor?.turnCount, 3);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "explains a structured pre-init configuration failure without changing its failed result or durable cursor",
    () => {
      const authChanges: boolean[] = [];
      const harness = makeHarness({
        newQueryPerSession: true,
        onAuthStatusChanged: (failed) =>
          Effect.sync(() => {
            authChanges.push(failed);
          }),
      });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const durableSessionId = "550e8400-e29b-41d4-a716-446655440000";
        const failedSessionId = "7368d0c7-40a3-4d8a-bcc1-ac80c49f2719";
        const lifecycleError =
          "config_file_invalid: Invalid Claude configuration at /private/config-fixture-marker.json";
        let completedDeferred: Deferred.Deferred<ProviderRuntimeEvent> | undefined;
        let exitedDeferred: Deferred.Deferred<void> | undefined;
        let childFrameDeferred: Deferred.Deferred<void> | undefined;
        const events: ProviderRuntimeEvent[] = [];
        const recorder = yield* adapter.streamEvents.pipe(
          Stream.runForEach((event) => {
            if (event.threadId !== RESUME_THREAD_ID) return Effect.void;
            events.push(event);
            if (event.type === "turn.completed" && completedDeferred)
              return Deferred.succeed(completedDeferred, event);
            if (event.type === "session.exited" && exitedDeferred)
              return Deferred.succeed(exitedDeferred, undefined);
            if (
              event.type === "session.state.changed" &&
              event.payload.reason === "session_state_changed:idle" &&
              childFrameDeferred
            )
              return Deferred.succeed(childFrameDeferred, undefined);
            return Effect.void;
          }),
          Effect.forkChild,
        );
        const cases: ReadonlyArray<{
          readonly kind: string;
          readonly reason?: string;
          readonly scope?: "parent_tool_use_id" | "agent_id" | "subagent_id";
          readonly guidance: boolean;
          readonly apiStatus?: number;
          readonly primaryAuthError?: "oauth_org_not_allowed";
        }> = [
          { kind: "structured", reason: "config_file_invalid", guidance: true },
          { kind: "unknown reason", reason: "future_config_failure", guidance: false },
          { kind: "prose lookalike", guidance: false },
          {
            kind: "child result",
            reason: "config_file_invalid",
            scope: "parent_tool_use_id",
            guidance: false,
          },
          {
            kind: "agent result",
            reason: "config_file_invalid",
            scope: "agent_id",
            guidance: false,
          },
          {
            kind: "HTTP 403",
            reason: "config_file_invalid",
            guidance: false,
            apiStatus: 403,
          },
          {
            kind: "typed primary authentication",
            reason: "config_file_invalid",
            guidance: false,
            primaryAuthError: "oauth_org_not_allowed",
          },
          {
            kind: "HTTP 401",
            reason: "config_file_invalid",
            guidance: false,
            apiStatus: 401,
          },
        ];
        for (const [
          index,
          { reason, scope, guidance, apiStatus, primaryAuthError },
        ] of cases.entries()) {
          completedDeferred = yield* Deferred.make<ProviderRuntimeEvent>();
          exitedDeferred = yield* Deferred.make<void>();
          childFrameDeferred = yield* Deferred.make<void>();
          events.length = 0;
          const session = yield* adapter.startSession({
            threadId: RESUME_THREAD_ID,
            resumeCursor: { resume: durableSessionId, turnCount: 3 },
            runtimeMode: "full-access",
          });
          const query = harness.queries.at(-1)!;
          const turn = yield* adapter.sendTurn({ threadId: session.threadId, input: "hello" });
          const { result: _result, ...resultFields } = makeSuccessfulClaudeResult(failedSessionId);
          if (primaryAuthError)
            query.emit(
              makeClaudeResponseLimitAssistant({
                sessionId: durableSessionId,
                text: "Synthetic primary sign-in restriction",
                error: primaryAuthError,
              }),
            );
          const failureFields = {
            ...resultFields,
            subtype: "error_during_execution",
            is_error: true,
            num_turns: 0,
            stop_reason: null,
            errors: [lifecycleError],
            ...(apiStatus === undefined ? {} : { api_error_status: apiStatus }),
          };
          query.emit({
            ...failureFields,
            ...(reason === undefined ? {} : { startup_failure_reason: reason }),
            ...(scope ? { [scope]: "child-config-owner" } : {}),
          } as unknown as SDKMessage);
          if (scope === "agent_id") {
            query.emit({
              type: "system",
              subtype: "session_state_changed",
              state: "idle",
              session_id: durableSessionId,
              uuid: "72000000-0000-4000-8000-000000000251",
            } as unknown as SDKMessage);
            yield* Deferred.await(childFrameDeferred);
            assert.isFalse(events.some((event) => event.type === "turn.completed"));
            assert.isFalse(
              events.some(
                (event) =>
                  event.diagnostic &&
                  readProviderDiagnosticErrorBody(event.diagnostic.snapshot.json)
                    ?.startupFailureReason === "config_file_invalid",
              ),
            );
            assert.equal((yield* adapter.listSessions())[0]?.activeTurnId, turn.turnId);
            query.emit(failureFields as unknown as SDKMessage);
          }
          const terminal = yield* Deferred.await(completedDeferred);
          assert.equal(terminal.type, "turn.completed");
          if (terminal.type !== "turn.completed")
            return assert.fail("Expected the configuration failure's terminal result.");
          assert.equal(terminal.turnId, turn.turnId);
          assert.equal(terminal.payload.state, "failed");
          assert.equal(terminal.payload.errorMessage, lifecycleError);
          assert.isDefined(terminal.diagnostic);
          assert.deepEqual(
            readProviderDiagnosticErrorBody(terminal.diagnostic!.snapshot.json),
            guidance
              ? {
                  message:
                    "Claude could not start because a configuration file is invalid. Correct the Claude configuration before sending your message again.",
                  startupFailureReason: "config_file_invalid",
                }
              : {
                  message: lifecycleError,
                  ...(apiStatus === 401
                    ? { errorType: "authentication_failed" }
                    : primaryAuthError
                      ? { errorType: primaryAuthError }
                      : {}),
                  ...(apiStatus === undefined ? {} : { apiErrorStatus: apiStatus }),
                },
          );
          if (guidance)
            assert.notInclude(terminal.diagnostic!.snapshot.json, "config-fixture-marker");
          const savedCursor = terminal.payload.resumeCursor as {
            resume?: string;
            turnCount?: number;
          };
          assert.equal(savedCursor.resume, durableSessionId);
          assert.equal(savedCursor.turnCount, 3);
          if (apiStatus === 401) {
            yield* Deferred.await(exitedDeferred);
            assert.equal(events.filter((event) => event.type === "session.exited").length, 1);
            assert.deepEqual(yield* adapter.listSessions(), []);
            assert.equal(query.closeCalls, 1);
          } else {
            const current = (yield* adapter.listSessions())[0]!;
            assert.deepEqual(current.resumeCursor, terminal.payload.resumeCursor);
            assert.equal((current.resumeCursor as { resume?: string }).resume, durableSessionId);
            assert.equal((current.resumeCursor as { turnCount?: number }).turnCount, 3);
            assert.equal(current.lastError, lifecycleError);
            assert.equal(query.closeCalls, 0);
            yield* adapter.stopSession(RESUME_THREAD_ID);
            yield* Deferred.await(exitedDeferred);
          }
          assert.equal(events.filter((event) => event.type === "turn.completed").length, 1);
          assert.deepEqual(authChanges, []);
          assert.equal(harness.createInputs.length, index + 1);
        }
        yield* Fiber.interrupt(recorder);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect("lets Claude allocate fresh session ids without persisting a zero-turn cursor", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(session.resumeCursor, undefined);
      assert.equal(createInput?.options.sessionId, undefined);
      assert.equal(createInput?.options.resume, undefined);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("ignores stale zero-turn Claude resume cursors on startup", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: RESUME_THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        resumeCursor: {
          threadId: RESUME_THREAD_ID,
          resume: "550e8400-e29b-41d4-a716-446655440000",
          turnCount: 0,
        },
        runtimeMode: "full-access",
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(session.resumeCursor, undefined);
      assert.equal(createInput?.options.resume, undefined);
      assert.equal(createInput?.options.sessionId, undefined);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("emits a durable Claude resume cursor after the first completed turn", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      const completedFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) => event.type === "turn.completed",
      ).pipe(Stream.runHead, Effect.forkChild);
      assert.equal(harness.getLastCreateQueryInput()?.options.sessionId, undefined);
      const sessionId = "550e8400-e29b-41d4-a716-446655440001";

      harness.query.emit({
        type: "assistant",
        session_id: sessionId,
        uuid: "assistant-first-turn",
        parent_tool_use_id: null,
        message: {
          id: "assistant-message-first-turn",
          content: [{ type: "text", text: "Hi" }],
        },
      } as unknown as SDKMessage);
      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: sessionId,
        uuid: "result-first-turn",
      } as unknown as SDKMessage);

      const completed = yield* Fiber.join(completedFiber);
      assert.equal(completed._tag, "Some");
      if (completed._tag !== "Some" || completed.value.type !== "turn.completed") {
        return;
      }
      const payload = completed.value.payload as {
        readonly resumeCursor?: {
          readonly threadId?: string;
          readonly resume?: string;
          readonly resumeSessionAt?: string;
          readonly turnCount?: number;
        };
      };
      assert.equal(payload.resumeCursor?.threadId, THREAD_ID);
      assert.equal(payload.resumeCursor?.resume, sessionId);
      assert.equal(payload.resumeCursor?.resumeSessionAt, undefined);
      assert.equal(payload.resumeCursor?.turnCount, 1);

      const activeSessions = yield* adapter.listSessions();
      assert.deepEqual(activeSessions[0]?.resumeCursor, payload.resumeCursor);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "refuses local-only rollback instead of claiming native conversation history changed",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;

        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
        });

        const firstTurn = yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "first",
          attachments: [],
        });

        const firstCompletedFiber = yield* Stream.filter(
          adapter.streamEvents,
          (event) => event.type === "turn.completed",
        ).pipe(Stream.runHead, Effect.forkChild);

        harness.query.emit({
          type: "result",
          subtype: "success",
          is_error: false,
          errors: [],
          session_id: "sdk-session-rollback",
          uuid: "result-first",
        } as unknown as SDKMessage);

        const firstCompleted = yield* Fiber.join(firstCompletedFiber);
        assert.equal(firstCompleted._tag, "Some");
        if (firstCompleted._tag === "Some" && firstCompleted.value.type === "turn.completed") {
          assert.equal(String(firstCompleted.value.turnId), String(firstTurn.turnId));
        }

        const secondTurn = yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "second",
          attachments: [],
        });

        const secondCompletedFiber = yield* Stream.filter(
          adapter.streamEvents,
          (event) => event.type === "turn.completed",
        ).pipe(Stream.runHead, Effect.forkChild);

        harness.query.emit({
          type: "result",
          subtype: "success",
          is_error: false,
          errors: [],
          session_id: "sdk-session-rollback",
          uuid: "result-second",
        } as unknown as SDKMessage);

        const secondCompleted = yield* Fiber.join(secondCompletedFiber);
        assert.equal(secondCompleted._tag, "Some");
        if (secondCompleted._tag === "Some" && secondCompleted.value.type === "turn.completed") {
          assert.equal(String(secondCompleted.value.turnId), String(secondTurn.turnId));
        }

        const threadBeforeRollback = yield* adapter.readThread(session.threadId);
        assert.equal(threadBeforeRollback.turns.length, 2);

        const rolledBack = yield* adapter.rollbackThread(session.threadId, 1).pipe(Effect.exit);
        assert.equal(rolledBack._tag, "Failure");

        const threadAfterRollback = yield* adapter.readThread(session.threadId);
        assert.equal(threadAfterRollback.turns.length, 2);
        assert.equal(threadAfterRollback.turns[0]?.id, firstTurn.turnId);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("updates model on sendTurn for the adapter's bound custom instance id", () => {
    const customInstanceId = ProviderInstanceId.make("claude_openrouter");
    const harness = makeHarness({ instanceId: customInstanceId });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        modelSelection: {
          instanceId: customInstanceId,
          model: "openai/gpt-5.5",
        },
        attachments: [],
      });

      assert.deepEqual(harness.query.setModelCalls, ["openai/gpt-5.5"]);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "does not re-set the Claude model when the session already uses the same effective API model",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const modelSelection = {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-4-6",
        };

        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          modelSelection,
          runtimeMode: "full-access",
        });

        const firstTurn = yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "hello",
          modelSelection,
          attachments: [],
        });
        harness.query.emit({
          type: "result",
          subtype: "success",
          is_error: false,
          errors: [],
          session_id: "claude-session-same-model",
          uuid: "result-same-model-first-turn",
          user_message_uuid: firstTurn.turnId,
        } as unknown as SDKMessage);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "hello again",
          modelSelection,
          attachments: [],
        });

        assert.deepEqual(harness.query.setModelCalls, []);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect("re-sets the Claude model when the effective API model changes", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      const firstTurn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-opus-4-6",
          [{ id: "contextWindow", value: "1m" }],
        ),
        attachments: [],
      });
      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "claude-session-model-change",
        uuid: "result-model-change-first-turn",
        user_message_uuid: firstTurn.turnId,
      } as unknown as SDKMessage);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello again",
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-4-6",
        },
        attachments: [],
      });

      assert.deepEqual(harness.query.setModelCalls, ["claude-opus-4-6[1m]", "claude-opus-4-6"]);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("starts the Claude query in plan mode for a first plan turn", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
        interactionMode: "plan",
      });
      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "plan this for me",
        interactionMode: "plan",
        attachments: [],
      });

      const createInput = harness.getLastCreateQueryInput();
      assert.equal(createInput?.options.permissionMode, "plan");
      assert.equal(createInput?.options.allowDangerouslySkipPermissions, true);
      assert.deepEqual(harness.query.setPermissionModeCalls, []);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "switches an established Claude session between Auto and Manual through the SDK",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "approval-required",
          interactionMode: "default",
        });
        const firstTurn = yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "inspect this",
          interactionMode: "default",
          attachments: [],
        });
        const turnCompletedFiber = yield* Stream.filter(
          adapter.streamEvents,
          (event) => event.type === "turn.completed",
        ).pipe(Stream.runHead, Effect.forkChild);
        harness.query.emit({
          type: "result",
          subtype: "success",
          is_error: false,
          errors: [],
          session_id: "sdk-session-auto-transition",
          uuid: "result-auto-transition",
          user_message_uuid: firstTurn.turnId,
        } as unknown as SDKMessage);
        yield* Fiber.join(turnCompletedFiber);

        const secondTurn = yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "continue in auto mode",
          interactionMode: "auto",
          attachments: [],
        });

        assert.deepEqual(harness.query.setPermissionModeCalls, ["auto"]);
        const autoCompletedFiber = yield* Stream.filter(
          adapter.streamEvents,
          (event) => event.type === "turn.completed",
        ).pipe(Stream.runHead, Effect.forkChild);
        harness.query.emit({
          type: "result",
          subtype: "success",
          is_error: false,
          errors: [],
          session_id: "sdk-session-auto-transition",
          uuid: "result-manual-transition",
          user_message_uuid: secondTurn.turnId,
        } as unknown as SDKMessage);
        yield* Fiber.join(autoCompletedFiber);
        yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "continue with manual approvals",
          interactionMode: "default",
          attachments: [],
        });
        assert.deepEqual(harness.query.setPermissionModeCalls, ["auto", "default"]);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect.each<{ runtimeMode: RuntimeMode; expectedBase: PermissionMode }>([
    { runtimeMode: "full-access", expectedBase: "bypassPermissions" },
    { runtimeMode: "approval-required", expectedBase: "default" },
    { runtimeMode: "auto-accept-edits", expectedBase: "acceptEdits" },
  ])(
    "restores $expectedBase permission mode after plan turn ($runtimeMode)",
    ({ runtimeMode, expectedBase }) => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;

        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode,
          interactionMode: "plan",
        });

        // First turn in plan mode
        yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "plan this",
          interactionMode: "plan",
          attachments: [],
        });

        // Complete the turn so we can send another
        const turnCompletedFiber = yield* Stream.filter(
          adapter.streamEvents,
          (event) => event.type === "turn.completed",
        ).pipe(Stream.runHead, Effect.forkChild);

        harness.query.emit({
          type: "result",
          subtype: "success",
          is_error: false,
          errors: [],
          session_id: `sdk-session-${runtimeMode}`,
          uuid: `result-${runtimeMode}`,
        } as unknown as SDKMessage);

        yield* Fiber.join(turnCompletedFiber);

        // Second turn back to default
        yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "now do it",
          interactionMode: "default",
          attachments: [],
        });

        assert.deepEqual(harness.query.setPermissionModeCalls, [expectedBase]);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect.each<{
    readonly source: "init" | "status";
    readonly observedMode: PermissionMode;
  }>([
    { source: "init", observedMode: "plan" },
    { source: "status", observedMode: "auto" },
  ])(
    "reconciles a primary native $observedMode observation from $source before the next turn",
    ({ source, observedMode }) => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "full-access" });
        yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);
        yield* adapter.sendTurn({
          threadId: THREAD_ID,
          input: "first",
          interactionMode: "default",
          attachments: [],
        });
        yield* Stream.take(adapter.streamEvents, 1).pipe(Stream.runDrain);
        const nativeSessionId = "71000000-0000-4000-8000-000000000207";
        emitWorkflowFixtureInit(
          harness.query,
          "2.1.314",
          nativeSessionId,
          [],
          source === "init" ? observedMode : "bypassPermissions",
        );
        yield* adapter.streamEvents.pipe(
          Stream.filter((event) => event.type === "session.configured"),
          Stream.runHead,
        );
        if (source === "status") {
          harness.query.emit({
            type: "system",
            subtype: "status",
            status: null,
            permissionMode: observedMode,
            session_id: nativeSessionId,
            uuid: "71000000-0000-4000-8000-000000000208",
          });
          yield* adapter.streamEvents.pipe(
            Stream.filter((event) => event.type === "session.state.changed"),
            Stream.runHead,
          );
        }
        const completed = yield* adapter.streamEvents.pipe(
          Stream.filter((event) => event.type === "turn.completed"),
          Stream.runHead,
          Effect.forkChild,
        );
        harness.query.emit(makeSuccessfulClaudeResult(nativeSessionId));
        yield* Fiber.join(completed);
        yield* adapter.sendTurn({
          threadId: THREAD_ID,
          input: "continue with the selected access policy",
          interactionMode: "default",
          attachments: [],
        });
        assert.deepEqual(harness.query.setPermissionModeCalls, ["bypassPermissions"]);
        assert.equal(
          harness.getLastCreateQueryInput()!.options.permissionMode,
          "bypassPermissions",
        );
        assert.equal(
          harness.getLastCreateQueryInput()!.options.allowDangerouslySkipPermissions,
          true,
        );
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "does not establish permission-mode ownership from pre-init status or a foreign resumed init",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const nativeSessionId = "71000000-0000-4000-8000-000000000211";
        const foreignSessionId = "71000000-0000-4000-8000-000000000213";
        yield* adapter.startSession({
          threadId: THREAD_ID,
          runtimeMode: "full-access",
          // A zero-turn cursor is intentionally not durable. This fixture
          // needs a real resumed opening so the foreign init cannot become
          // the first legitimate owner of an otherwise fresh query.
          resumeCursor: { threadId: THREAD_ID, resume: nativeSessionId, turnCount: 1 },
        });
        yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);
        assert.equal(harness.getLastCreateQueryInput()!.options.resume, nativeSessionId);
        assert.equal(
          harness.getLastCreateQueryInput()!.options.permissionMode,
          "bypassPermissions",
        );
        yield* adapter.sendTurn({
          threadId: THREAD_ID,
          input: "first",
          interactionMode: "default",
        });
        yield* Stream.take(adapter.streamEvents, 1).pipe(Stream.runDrain);
        // sendTurn has completed its setter path before any candidate frame.
        // Keep that completed opening baseline separate from observations.
        assert.deepEqual(harness.query.setPermissionModeCalls, []);
        harness.query.emit({
          type: "system",
          subtype: "status",
          status: null,
          permissionMode: "plan",
          session_id: nativeSessionId,
          uuid: "71000000-0000-4000-8000-000000000212",
        });
        emitWorkflowFixtureInit(harness.query, "2.1.314", foreignSessionId, [], "auto");
        harness.query.emit({
          type: "system",
          subtype: "status",
          status: null,
          permissionMode: "auto",
          session_id: foreignSessionId,
          uuid: "71000000-0000-4000-8000-000000000214",
        });
        const firstCompleted = yield* adapter.streamEvents.pipe(
          Stream.filter((event) => event.type === "turn.completed"),
          Stream.runHead,
          Effect.forkChild,
        );
        harness.query.emit(makeSuccessfulClaudeResult(nativeSessionId));
        yield* Fiber.join(firstCompleted);
        yield* adapter.sendTurn({
          threadId: THREAD_ID,
          input: "second",
          interactionMode: "default",
        });
        assert.deepEqual(harness.query.setPermissionModeCalls, []);

        // A later valid init is still allowed to establish the first native
        // owner. The earlier status must not fabricate or permanently poison it.
        emitWorkflowFixtureInit(harness.query, "2.1.314", nativeSessionId, [], "plan");
        yield* adapter.streamEvents.pipe(
          Stream.filter((event) => event.type === "session.configured"),
          Stream.runHead,
        );
        const secondCompleted = yield* adapter.streamEvents.pipe(
          Stream.filter((event) => event.type === "turn.completed"),
          Stream.runHead,
          Effect.forkChild,
        );
        harness.query.emit(makeSuccessfulClaudeResult(nativeSessionId));
        yield* Fiber.join(secondCompleted);
        yield* adapter.sendTurn({
          threadId: THREAD_ID,
          input: "third",
          interactionMode: "default",
        });
        assert.deepEqual(harness.query.setPermissionModeCalls, ["bypassPermissions"]);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "keeps foreign init/status chains and malformed or child observations outside the permission owner",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "full-access" });
        yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);
        yield* adapter.sendTurn({
          threadId: THREAD_ID,
          input: "first",
          interactionMode: "default",
        });
        yield* Stream.take(adapter.streamEvents, 1).pipe(Stream.runDrain);
        const nativeSessionId = "71000000-0000-4000-8000-000000000221";
        const foreignSessionId = "71000000-0000-4000-8000-000000000222";
        emitWorkflowFixtureInit(harness.query, "2.1.314", nativeSessionId, [], "bypassPermissions");
        yield* adapter.streamEvents.pipe(
          Stream.filter((event) => event.type === "session.configured"),
          Stream.runHead,
        );
        // The legacy history path may observe another id. It must not let this
        // two-frame chain replace the independent native permission owner.
        emitWorkflowFixtureInit(harness.query, "2.1.314", foreignSessionId, [], "auto");
        const status = {
          type: "system" as const,
          subtype: "status" as const,
          status: null,
          permissionMode: "auto" as const,
          session_id: nativeSessionId,
          uuid: "71000000-0000-4000-8000-000000000223" as const,
        };
        harness.query.emit({ ...status, session_id: foreignSessionId });
        for (const fields of [
          // This ordinary child frame first restores the legacy history cursor
          // to the primary id. The task-scoped negatives must then be rejected
          // by permission ownership, not by a leftover foreign-session guard.
          { parent_tool_use_id: "foreign-child" },
          { task_id: "foreign-task", parent_task_id: "foreign-parent" },
          { task_id: "foreign-task" },
          { agent_id: "foreign-agent" },
          { permissionMode: "unsupported-mode" },
          { permissionMode: undefined },
          { session_id: ` ${nativeSessionId} ` },
        ]) {
          harness.query.emit({ ...status, ...fields } as unknown as SDKMessage);
        }
        const inherited = Object.assign(Object.create({ permissionMode: "auto" }), {
          type: status.type,
          subtype: status.subtype,
          status: status.status,
          session_id: nativeSessionId,
          uuid: "71000000-0000-4000-8000-000000000224",
        }) as SDKMessage;
        harness.query.emit(inherited);
        // Even an undefined inherited/accessor task field is not an absent
        // native JSON scope. Neither shape may qualify query-level mode proof.
        const inheritedTaskScope = Object.assign(Object.create({ task_id: undefined }), status);
        harness.query.emit(inheritedTaskScope as SDKMessage);
        const accessorTaskScope = Object.defineProperty({ ...status }, "task_id", {
          get: () => undefined,
        });
        harness.query.emit(accessorTaskScope as SDKMessage);
        const completed = yield* adapter.streamEvents.pipe(
          Stream.filter((event) => event.type === "turn.completed"),
          Stream.runHead,
          Effect.forkChild,
        );
        // The exact primary result is an ordered public completion barrier after
        // every candidate, not a fabricated success for the ignored metadata.
        harness.query.emit(makeSuccessfulClaudeResult(nativeSessionId));
        yield* Fiber.join(completed);
        yield* adapter.sendTurn({
          threadId: THREAD_ID,
          input: "second",
          interactionMode: "default",
        });
        assert.deepEqual(harness.query.setPermissionModeCalls, []);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "retires a held old-query mode observation before the replacement establishes its own owner",
    () =>
      Effect.gen(function* () {
        const enteredLogger = yield* Deferred.make<void>();
        const releaseLogger = yield* Deferred.make<void>();
        const oldQueryClosed = yield* Deferred.make<void>();
        const heldUuid = "71000000-0000-4000-8000-000000000231";
        const isStatusLog = Schema.is(
          Schema.Struct({
            event: Schema.Struct({ method: Schema.Literal("claude/system/status") }),
          }),
        );
        let holdStatus = true;
        const harness = makeHarness({
          newQueryPerSession: true,
          nativeEventLogger: {
            filePath: "memory://permission-mode-retirement",
            write: (entry) =>
              holdStatus && isStatusLog(entry)
                ? Deferred.succeed(enteredLogger, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseLogger)),
                    Effect.uninterruptible,
                  )
                : Effect.void,
            close: () => Effect.void,
          },
        });
        const originalClose = harness.query.close;
        const closeObserver = vi.spyOn(harness.query, "close").mockImplementation(() => {
          originalClose();
          // This acknowledges the exact synthetic Query.close implementation,
          // never an OS process exit or a successful provider installation.
          Effect.runSync(Deferred.succeed(oldQueryClosed, undefined));
        });
        yield* Effect.gen(function* () {
          const adapter = yield* ClaudeAdapter;
          const original = yield* adapter.startSession({
            threadId: THREAD_ID,
            runtimeMode: "full-access",
          });
          yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);
          yield* adapter.sendTurn({
            threadId: THREAD_ID,
            input: "first",
            interactionMode: "default",
          });
          yield* Stream.take(adapter.streamEvents, 1).pipe(Stream.runDrain);
          const oldNativeSession = "71000000-0000-4000-8000-000000000232";
          emitWorkflowFixtureInit(
            harness.query,
            "2.1.314",
            oldNativeSession,
            [],
            "bypassPermissions",
          );
          yield* adapter.streamEvents.pipe(
            Stream.filter((event) => event.type === "session.configured"),
            Stream.runHead,
          );
          harness.query.emit({
            type: "system",
            subtype: "status",
            status: null,
            permissionMode: "auto",
            session_id: oldNativeSession,
            uuid: heldUuid,
          });
          yield* Deferred.await(enteredLogger);
          holdStatus = false;
          const replacementFiber = yield* adapter
            .startSession({ threadId: THREAD_ID, runtimeMode: "full-access" })
            .pipe(Effect.forkChild);
          yield* Deferred.await(oldQueryClosed);
          yield* Deferred.succeed(releaseLogger, undefined);
          const replacement = yield* Fiber.join(replacementFiber);
          assert.notEqual(replacement.subagentRuntimeId, original.subagentRuntimeId);
          const query = harness.queries[1];
          assert.ok(query);
          const turn = yield* adapter.sendTurn({
            threadId: THREAD_ID,
            input: "new query",
            interactionMode: "default",
          });
          assert.deepEqual(query!.setPermissionModeCalls, []);
          assert.deepEqual(harness.query.setPermissionModeCalls, []);

          const newNativeSession = "71000000-0000-4000-8000-000000000233";
          emitWorkflowFixtureInit(query!, "2.1.314", newNativeSession, [], "plan");
          yield* adapter.streamEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "session.configured" && event.raw?.method === "claude/system/init",
            ),
            Stream.runHead,
          );
          const completed = yield* adapter.streamEvents.pipe(
            Stream.filter(
              (event) => event.type === "turn.completed" && event.turnId === turn.turnId,
            ),
            Stream.runHead,
            Effect.forkChild,
          );
          query!.emit(makeSuccessfulClaudeResult(newNativeSession));
          yield* Fiber.join(completed);
          yield* adapter.sendTurn({
            threadId: THREAD_ID,
            input: "next",
            interactionMode: "default",
          });
          assert.deepEqual(query!.setPermissionModeCalls, ["bypassPermissions"]);
        }).pipe(
          // Install unconditional gate retirement around the body before any
          // native-message acquisition can block teardown of the scoped adapter.
          Effect.ensuring(Deferred.succeed(releaseLogger, undefined)),
          Effect.ensuring(Effect.sync(() => closeObserver.mockRestore())),
          Effect.provide(harness.layer),
        );
      }),
  );

  it.effect(
    "re-establishes Full access permission-mode ownership after conversation_reset only on the new session's primary init",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "full-access" });
        yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);
        yield* adapter.sendTurn({
          threadId: THREAD_ID,
          input: "first",
          interactionMode: "default",
        });
        yield* Stream.take(adapter.streamEvents, 1).pipe(Stream.runDrain);

        const canUseTool = harness.getLastCreateQueryInput()?.options.canUseTool;
        assert.ok(canUseTool);

        const oldSessionId = "71000000-0000-4000-8000-000000000241";
        const newSessionId = "71000000-0000-4000-8000-000000000242";
        const foreignSessionId = "71000000-0000-4000-8000-000000000243";

        // 1. Primary init adopts bypassPermissions for oldSessionId -> tool auto-approved.
        emitWorkflowFixtureInit(harness.query, "2.1.318", oldSessionId, [], "bypassPermissions");
        yield* adapter.streamEvents.pipe(
          Stream.filter((event) => event.type === "session.configured"),
          Stream.runHead,
        );
        const beforeResetDecision = yield* Effect.promise(() =>
          canUseTool!("Bash", { command: "echo before-reset" }, {
            signal: new AbortController().signal,
            toolUseID: "tool-before-reset",
          } as Parameters<typeof canUseTool>[2]),
        );
        assert.ok(beforeResetDecision);
        assert.equal(beforeResetDecision.behavior, "allow");

        // Helper: verify a tool request asks (opens request.opened) instead of auto-approving.
        const expectToolRequestAsks = (
          toolUseID: string,
          extra?: Partial<Parameters<typeof canUseTool>[2]>,
        ) =>
          Effect.gen(function* () {
            const openedFiber = yield* adapter.streamEvents.pipe(
              Stream.filter((event) => event.type === "request.opened"),
              Stream.runHead,
              Effect.forkChild({ startImmediately: true }),
            );
            const decisionPromise = canUseTool!("Bash", { command: `echo ${toolUseID}` }, {
              signal: new AbortController().signal,
              toolUseID,
              ...extra,
            } as Parameters<typeof canUseTool>[2]);
            const race = yield* Effect.raceFirst(
              Fiber.join(openedFiber).pipe(
                Effect.map((event) => ({ kind: "opened" as const, event })),
              ),
              Effect.promise(() => decisionPromise).pipe(
                Effect.map((decision) => ({ kind: "decided" as const, decision })),
              ),
            ).pipe(Effect.ensuring(Fiber.interrupt(openedFiber)));
            assert.equal(race.kind, "opened");
            if (race.kind === "opened" && race.event._tag === "Some") {
              const requestId = race.event.value.requestId;
              assert.ok(requestId);
              yield* adapter.respondToRequest(
                THREAD_ID,
                ApprovalRequestId.make(requestId!),
                "decline",
              );
            }
            const decision = yield* Effect.promise(() => decisionPromise);
            assert.ok(decision);
            assert.equal(decision.behavior, "deny");
          });

        // Helper: verify a tool request auto-approves instead of opening request.opened.
        const expectToolRequestAutoApproves = (toolUseID: string) =>
          Effect.gen(function* () {
            const openedFiber = yield* adapter.streamEvents.pipe(
              Stream.filter((event) => event.type === "request.opened"),
              Stream.runHead,
              Effect.forkChild({ startImmediately: true }),
            );
            const decisionPromise = canUseTool!("Bash", { command: `echo ${toolUseID}` }, {
              signal: new AbortController().signal,
              toolUseID,
            } as Parameters<typeof canUseTool>[2]);
            const race = yield* Effect.raceFirst(
              Effect.promise(() => decisionPromise).pipe(
                Effect.map((decision) => ({ kind: "decided" as const, decision })),
              ),
              Fiber.join(openedFiber).pipe(
                Effect.map((event) => ({ kind: "opened" as const, event })),
              ),
            ).pipe(Effect.ensuring(Fiber.interrupt(openedFiber)));
            if (
              race.kind === "opened" &&
              race.event._tag === "Some" &&
              race.event.value.requestId
            ) {
              yield* adapter.respondToRequest(
                THREAD_ID,
                ApprovalRequestId.make(race.event.value.requestId),
                "decline",
              );
            }
            assert.equal(race.kind, "decided");
            if (race.kind === "decided") {
              assert.ok(race.decision);
              assert.equal(race.decision.behavior, "allow");
            }
          });

        // 2. Accepted primary conversation_reset withdraws old owner and adopted mode immediately.
        const resetEventFiber = yield* adapter.streamEvents.pipe(
          Stream.filter((event) => event.type === "thread.state.changed"),
          Stream.runHead,
          Effect.forkChild({ startImmediately: true }),
        );
        harness.query.emit({
          type: "conversation_reset",
          session_id: oldSessionId,
          new_conversation_id: newSessionId,
          trigger: "clear",
          uuid: "71000000-0000-4000-8000-000000000244",
        } as unknown as SDKMessage);
        yield* Fiber.join(resetEventFiber);

        // Between reset and new primary init, nothing may be auto-approved.
        yield* expectToolRequestAsks("tool-between-reset-and-init");

        // Late old-session init/status, foreign init, child init, and pre-init status grant nothing.
        const rejectedEventsSettled = yield* adapter.streamEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "session.configured" && event.raw?.method === "claude/system/init",
          ),
          Stream.take(2),
          Stream.runDrain,
          Effect.forkChild({ startImmediately: true }),
        );
        emitWorkflowFixtureInit(harness.query, "2.1.318", oldSessionId, [], "bypassPermissions");
        harness.query.emit({
          type: "system",
          subtype: "status",
          status: null,
          permissionMode: "bypassPermissions",
          session_id: oldSessionId,
          uuid: "71000000-0000-4000-8000-000000000245",
        });
        emitWorkflowFixtureInit(
          harness.query,
          "2.1.318",
          foreignSessionId,
          [],
          "bypassPermissions",
        );
        harness.query.emit({
          type: "system",
          subtype: "init",
          session_id: newSessionId,
          parent_tool_use_id: "child-tool-1",
          permissionMode: "bypassPermissions",
          claude_code_version: "2.1.318",
          uuid: "71000000-0000-4000-8000-000000000246",
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "system",
          subtype: "status",
          status: null,
          permissionMode: "bypassPermissions",
          session_id: newSessionId,
          uuid: "71000000-0000-4000-8000-000000000247",
        });
        yield* Fiber.join(rejectedEventsSettled);
        yield* expectToolRequestAsks("tool-after-rejected-reports");

        // 3. Primary init for newSessionId with bypassPermissions re-establishes ownership.
        const newInitConfigured = yield* adapter.streamEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "session.configured" && event.raw?.method === "claude/system/init",
          ),
          Stream.runHead,
          Effect.forkChild({ startImmediately: true }),
        );
        emitWorkflowFixtureInit(harness.query, "2.1.318", newSessionId, [], "bypassPermissions");
        yield* Fiber.join(newInitConfigured);

        yield* expectToolRequestAutoApproves("tool-after-new-init");

        // An explicit ask rule still asks even after re-adoption.
        yield* expectToolRequestAsks("tool-explicit-ask-rule", {
          matchedAskRule: { toolName: "Bash", ruleContent: "rm -rf" },
        } as Partial<Parameters<typeof canUseTool>[2]>);

        // A late downgrade status with the old session id and foreign/child resets
        // do not disturb the new owner once the current session cursor aligns.
        const ignoredFramesSettled = yield* adapter.streamEvents.pipe(
          Stream.filter((event) => event.type === "thread.state.changed"),
          Stream.take(2),
          Stream.runDrain,
          Effect.forkChild({ startImmediately: true }),
        );
        harness.query.emit({
          type: "system",
          subtype: "status",
          status: null,
          permissionMode: "default",
          session_id: oldSessionId,
          uuid: "71000000-0000-4000-8000-000000000248",
        });
        harness.query.emit({
          type: "conversation_reset",
          session_id: foreignSessionId,
          new_conversation_id: "71000000-0000-4000-8000-000000000249",
          trigger: "clear",
          uuid: "71000000-0000-4000-8000-00000000024a",
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "conversation_reset",
          session_id: newSessionId,
          parent_tool_use_id: "child-reset-1",
          new_conversation_id: "71000000-0000-4000-8000-00000000024b",
          trigger: "clear",
          uuid: "71000000-0000-4000-8000-00000000024c",
        } as unknown as SDKMessage);
        yield* Fiber.join(ignoredFramesSettled);
        yield* expectToolRequestAutoApproves("tool-after-old-status-and-ignored-resets");

        // A primary downgrade status for the new session withdraws adoption immediately.
        const downgradeSettled = yield* adapter.streamEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "session.state.changed" &&
              event.raw?.method === "claude/system/status",
          ),
          Stream.runHead,
          Effect.forkChild({ startImmediately: true }),
        );
        harness.query.emit({
          type: "system",
          subtype: "status",
          status: null,
          permissionMode: "default",
          session_id: newSessionId,
          uuid: "71000000-0000-4000-8000-00000000024d",
        });
        yield* Fiber.join(downgradeSettled);
        yield* expectToolRequestAsks("tool-after-new-session-downgrade");
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect("skips redundant or absent permission mode control requests on first sendTurn", () => {
    const harness = makeHarness({ newQueryPerSession: true });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      for (const interactionMode of ["default", undefined] as const) {
        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
          ...(interactionMode !== undefined ? { interactionMode } : {}),
        });
        const query = harness.queries.at(-1)!;
        yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "hello",
          ...(interactionMode !== undefined ? { interactionMode } : {}),
          attachments: [],
        });

        assert.equal(
          harness.getLastCreateQueryInput()?.options.permissionMode,
          "bypassPermissions",
        );
        assert.deepEqual(query.setPermissionModeCalls, []);
        yield* adapter.stopSession(session.threadId);
      }
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("captures ExitPlanMode as a proposed plan and denies auto-exit", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
        interactionMode: "plan",
      });

      yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "plan this",
        interactionMode: "plan",
        attachments: [],
      });
      yield* Stream.take(adapter.streamEvents, 1).pipe(Stream.runDrain);

      const createInput = harness.getLastCreateQueryInput();
      const canUseTool = createInput?.options.canUseTool;
      assert.equal(typeof canUseTool, "function");
      if (!canUseTool) {
        return;
      }

      const permissionPromise = canUseTool(
        "ExitPlanMode",
        {
          plan: "# Ship it\n\n- one\n- two",
          allowedPrompts: [{ tool: "Bash", prompt: "run tests" }],
        },
        {
          signal: new AbortController().signal,
          toolUseID: "tool-exit-1",
          requestId: "permission-request-exit-1",
        },
      );

      const proposedEvent = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(proposedEvent._tag, "Some");
      if (proposedEvent._tag !== "Some") {
        return;
      }
      assert.equal(proposedEvent.value.type, "turn.proposed.completed");
      if (proposedEvent.value.type !== "turn.proposed.completed") {
        return;
      }
      assert.equal(proposedEvent.value.payload.planMarkdown, "# Ship it\n\n- one\n- two");
      assert.deepEqual(proposedEvent.value.providerRefs, {
        providerItemId: ProviderItemId.make("tool-exit-1"),
      });

      const permissionResult = yield* Effect.promise(() => permissionPromise);
      assert.equal((permissionResult as PermissionResult).behavior, "deny");
      const deniedResult = permissionResult as PermissionResult & {
        message?: string;
      };
      assert.equal(deniedResult.message?.includes("captured your proposed plan"), true);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("extracts proposed plans from assistant ExitPlanMode snapshots", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
        interactionMode: "plan",
      });

      yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "plan this",
        interactionMode: "plan",
        attachments: [],
      });
      yield* Stream.take(adapter.streamEvents, 1).pipe(Stream.runDrain);

      const proposedEventFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) => event.type === "turn.proposed.completed",
      ).pipe(Stream.runHead, Effect.forkChild);

      harness.query.emit({
        type: "assistant",
        session_id: "sdk-session-exit-plan",
        uuid: "assistant-exit-plan",
        parent_tool_use_id: null,
        message: {
          model: "claude-opus-4-6",
          id: "msg-exit-plan",
          type: "message",
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "tool-exit-2",
              name: "ExitPlanMode",
              input: {
                plan: "# Final plan\n\n- capture it",
              },
            },
          ],
          stop_reason: null,
          stop_sequence: null,
          usage: {},
        },
      } as unknown as SDKMessage);

      const proposedEvent = yield* Fiber.join(proposedEventFiber);
      assert.equal(proposedEvent._tag, "Some");
      if (proposedEvent._tag !== "Some") {
        return;
      }
      assert.equal(proposedEvent.value.type, "turn.proposed.completed");
      if (proposedEvent.value.type !== "turn.proposed.completed") {
        return;
      }
      assert.equal(proposedEvent.value.payload.planMarkdown, "# Final plan\n\n- capture it");
      assert.deepEqual(proposedEvent.value.providerRefs, {
        providerItemId: ProviderItemId.make("tool-exit-2"),
      });
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("handles AskUserQuestion via user-input.requested/resolved lifecycle", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      // Start session in approval-required mode so canUseTool fires.
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "approval-required",
      });

      // Drain the session startup events (started, configured, state.changed).
      yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);

      yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "question turn",
        attachments: [],
      });
      yield* Stream.take(adapter.streamEvents, 1).pipe(Stream.runDrain);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-user-input-1",
        uuid: "stream-user-input-thread",
        parent_tool_use_id: null,
        event: {
          type: "message_start",
          message: {
            id: "msg-user-input-thread",
          },
        },
      } as unknown as SDKMessage);

      const threadStarted = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(threadStarted._tag, "Some");
      if (threadStarted._tag !== "Some" || threadStarted.value.type !== "thread.started") {
        return;
      }

      const createInput = harness.getLastCreateQueryInput();
      const canUseTool = createInput?.options.canUseTool;
      assert.equal(typeof canUseTool, "function");
      if (!canUseTool) {
        return;
      }

      // Simulate Claude calling AskUserQuestion with structured questions.
      const askInput = {
        questions: [
          {
            question: "Which framework?",
            header: "Framework",
            options: [
              { label: "React", description: "React.js" },
              { label: "Vue", description: "Vue.js" },
            ],
            multiSelect: false,
          },
        ],
      };

      const permissionPromise = canUseTool("AskUserQuestion", askInput, {
        signal: new AbortController().signal,
        toolUseID: "tool-ask-1",
        requestId: "permission-request-ask-1",
      });

      // The adapter should emit a user-input.requested event.
      const requestedEvent = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(requestedEvent._tag, "Some");
      if (requestedEvent._tag !== "Some") {
        return;
      }
      assert.equal(requestedEvent.value.type, "user-input.requested");
      if (requestedEvent.value.type !== "user-input.requested") {
        return;
      }
      const requestId = requestedEvent.value.requestId;
      assert.equal(typeof requestId, "string");
      assert.equal(requestedEvent.value.payload.questions.length, 1);
      assert.equal(requestedEvent.value.payload.questions[0]?.question, "Which framework?");
      // Regression for #2388: `id` must equal the full question text so the
      // UI's draft-answer key matches what the SDK looks up downstream.
      assert.equal(requestedEvent.value.payload.questions[0]?.id, "Which framework?");
      assert.deepEqual(requestedEvent.value.providerRefs, {
        providerItemId: ProviderItemId.make("tool-ask-1"),
      });

      // Respond with the user's answers.
      yield* adapter.respondToUserInput(session.threadId, ApprovalRequestId.make(requestId!), {
        "Which framework?": "React",
      });

      // The adapter should emit a user-input.resolved event.
      const resolvedEvent = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(resolvedEvent._tag, "Some");
      if (resolvedEvent._tag !== "Some") {
        return;
      }
      assert.equal(resolvedEvent.value.type, "user-input.resolved");
      if (resolvedEvent.value.type !== "user-input.resolved") {
        return;
      }
      assert.deepEqual(resolvedEvent.value.payload.answers, {
        "Which framework?": "React",
      });
      assert.deepEqual(resolvedEvent.value.providerRefs, {
        providerItemId: ProviderItemId.make("tool-ask-1"),
      });

      // The canUseTool promise should resolve with the answers in SDK format.
      const permissionResult = yield* Effect.promise(() => permissionPromise);
      assert.equal((permissionResult as PermissionResult).behavior, "allow");
      const updatedInput = (permissionResult as { updatedInput: Record<string, unknown> })
        .updatedInput;
      assert.deepEqual(updatedInput.answers, { "Which framework?": "React" });
      // Original questions should be passed through.
      assert.deepEqual(updatedInput.questions, askInput.questions);

      // Compatibility check for #2388: the answers shape we hand to the SDK
      // must produce a non-empty rendered tool_result on BOTH SDK iteration
      // patterns we have seen, so we don't regress the issue and we don't
      // break users still on the older Claude CLI.
      const sdkAnswers = updatedInput.answers as Record<string, unknown>;
      const sdkQuestions = updatedInput.questions as ReadonlyArray<{
        readonly question: string;
      }>;

      // Claude CLI 2.1.119 — key-agnostic Object.entries iteration. Any key
      // works here, but it must at least round-trip into a non-empty string.
      const v119Rendered = Object.entries(sdkAnswers)
        .map(([key, value]) => `"${key}"="${String(value)}"`)
        .join(", ");
      assert.equal(v119Rendered, '"Which framework?"="React"');

      // Claude CLI 2.1.121 — lookup by full question text. This is the path
      // that regressed in #2388 when the answers were keyed by `header`.
      const v121Rendered = sdkQuestions
        .map(({ question }) => {
          const answer = sdkAnswers[question];
          return answer === undefined ? null : `"${question}"="${String(answer)}"`;
        })
        .filter((entry): entry is string => entry !== null)
        .join(", ");
      assert.notEqual(v121Rendered, "", "Expected non-empty SDK 2.1.121 tool_result (#2388)");
      assert.equal(v121Rendered, '"Which framework?"="React"');
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "binds Skip and Dismiss to an advertised native callback and keeps real answers",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "full-access" });
        yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);
        yield* adapter.sendTurn({ threadId: THREAD_ID, input: "Ask me", attachments: [] });
        yield* Stream.take(adapter.streamEvents, 1).pipe(Stream.runDrain);
        emitWorkflowFixtureInit(harness.query, "2.1.314", WORKFLOW_FIXTURE_SESSION_ID, [
          "ask_user_question_unanswered_v1",
        ]);
        yield* adapter.streamEvents.pipe(
          Stream.filter((event) => event.type === "session.configured"),
          Stream.runHead,
        );
        const canUseTool = harness.getLastCreateQueryInput()!.options.canUseTool!;
        const input = {
          questions: ["Framework?", "Theme?", "Deploy?"].map((question) => ({
            question,
            header: "Choice",
            options: [],
            multiSelect: false,
          })),
        };
        const permission = canUseTool("AskUserQuestion", input, {
          signal: new AbortController().signal,
          toolUseID: "ask-capable",
          requestId: "native-capable",
        });
        const opened = yield* adapter.streamEvents.pipe(
          Stream.filter((event) => event.type === "user-input.requested"),
          Stream.runHead,
        );
        if (opened._tag !== "Some" || opened.value.type !== "user-input.requested")
          return assert.fail("Expected native question callback");
        assert.equal(opened.value.payload.supportsUnanswered, true);
        const requestId = ApprovalRequestId.make(String(opened.value.requestId));
        // Invalid answers must not consume the callback; the exact same request
        // can still receive one valid mixed response afterwards.
        for (const [answers, unanswered] of [
          [{ "Framework?": "React" }, { "Theme?": "skipped" }],
          [
            { "Framework?": "React" },
            { "Framework?": "skipped", "Theme?": "skipped", "Deploy?": "dismissed" },
          ],
          [
            { "Framework?": "React" },
            { "Theme?": "skipped", "Deploy?": "dismissed", foreign: "skipped" },
          ],
        ] as const) {
          const invalid = yield* adapter
            .respondToUserInput(THREAD_ID, requestId, answers, unanswered)
            .pipe(Effect.exit);
          assert.equal(invalid._tag, "Failure");
        }
        yield* adapter.respondToUserInput(
          THREAD_ID,
          requestId,
          { "Framework?": "React" },
          {
            "Theme?": "skipped",
            "Deploy?": "dismissed",
          },
        );
        const resolved = yield* adapter.streamEvents.pipe(
          Stream.filter((event) => event.type === "user-input.resolved"),
          Stream.runHead,
        );
        if (resolved._tag !== "Some" || resolved.value.type !== "user-input.resolved")
          return assert.fail("Expected resolved callback");
        assert.deepEqual(resolved.value.payload.answers, { "Framework?": "React" });
        assert.deepEqual(resolved.value.payload.unanswered, {
          "Theme?": "skipped",
          "Deploy?": "dismissed",
        });
        assert.deepEqual(yield* Effect.promise(() => permission), {
          behavior: "allow",
          updatedInput: {
            questions: input.questions,
            answers: { "Framework?": "React" },
            annotations: {
              "Theme?": { unanswered: "skipped" },
              "Deploy?": { unanswered: "dismissed" },
            },
          },
        });
        assert.equal(
          (yield* adapter
            .respondToUserInput(
              THREAD_ID,
              requestId,
              {},
              {
                "Framework?": "skipped",
                "Theme?": "skipped",
                "Deploy?": "dismissed",
              },
            )
            .pipe(Effect.exit))._tag,
          "Failure",
        );
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect("does not infer unanswered support from a newer version or a renderer response", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "full-access" });
      yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);
      yield* adapter.sendTurn({ threadId: THREAD_ID, input: "Ask me", attachments: [] });
      yield* Stream.take(adapter.streamEvents, 1).pipe(Stream.runDrain);
      emitWorkflowFixtureInit(harness.query, "2.1.314");
      yield* adapter.streamEvents.pipe(
        Stream.filter((event) => event.type === "session.configured"),
        Stream.runHead,
      );
      const canUseTool = harness.getLastCreateQueryInput()!.options.canUseTool!;
      const input = { questions: [{ question: "Choice?", header: "Choice", options: [] }] };
      const permission = canUseTool("AskUserQuestion", input, {
        signal: new AbortController().signal,
        toolUseID: "ask-legacy",
        requestId: "native-legacy",
      });
      const opened = yield* adapter.streamEvents.pipe(
        Stream.filter((event) => event.type === "user-input.requested"),
        Stream.runHead,
      );
      if (opened._tag !== "Some" || opened.value.type !== "user-input.requested")
        return assert.fail("Expected native question callback");
      assert.equal(Object.hasOwn(opened.value.payload, "supportsUnanswered"), false);
      const id = ApprovalRequestId.make(String(opened.value.requestId));
      assert.equal(
        (yield* adapter
          .respondToUserInput(THREAD_ID, id, {}, { "Choice?": "dismissed" })
          .pipe(Effect.exit))._tag,
        "Failure",
      );
      yield* adapter.respondToUserInput(THREAD_ID, id, { "Choice?": "Actual answer" });
      assert.deepEqual(yield* Effect.promise(() => permission), {
        behavior: "allow",
        updatedInput: { questions: input.questions, answers: { "Choice?": "Actual answer" } },
      });
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect(
    "rejects unanswered response after receiving a terminal result before projecting it",
    () =>
      Effect.gen(function* () {
        const enteredLogger = yield* Deferred.make<void>();
        const releaseLogger = yield* Deferred.make<void>();
        let holdLogger = false;
        const harness = makeHarness({
          nativeEventLogger: {
            filePath: "memory://unanswered-terminal-fence",
            write: () =>
              holdLogger
                ? Deferred.succeed(enteredLogger, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseLogger)),
                  )
                : Effect.void,
            close: () => Effect.void,
          },
        });
        yield* Effect.gen(function* () {
          const adapter = yield* ClaudeAdapter;
          yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "full-access" });
          yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);
          yield* adapter.sendTurn({ threadId: THREAD_ID, input: "Ask me", attachments: [] });
          yield* Stream.take(adapter.streamEvents, 1).pipe(Stream.runDrain);
          emitWorkflowFixtureInit(harness.query, "2.1.314", WORKFLOW_FIXTURE_SESSION_ID, [
            "ask_user_question_unanswered_v1",
          ]);
          yield* adapter.streamEvents.pipe(
            Stream.filter((event) => event.type === "session.configured"),
            Stream.runHead,
          );
          const controller = new AbortController();
          const permission = harness.getLastCreateQueryInput()!.options.canUseTool!(
            "AskUserQuestion",
            {
              questions: [{ question: "Choice?", header: "Choice", options: [] }],
            },
            { signal: controller.signal, toolUseID: "ask-terminal", requestId: "native-terminal" },
          );
          const opened = yield* adapter.streamEvents.pipe(
            Stream.filter((event) => event.type === "user-input.requested"),
            Stream.runHead,
          );
          if (opened._tag !== "Some" || opened.value.type !== "user-input.requested")
            return assert.fail("Expected native question callback");
          assert.equal(opened.value.payload.supportsUnanswered, true);
          holdLogger = true;
          harness.query.emit(makeSuccessfulClaudeResult(WORKFLOW_FIXTURE_SESSION_ID));
          yield* Deferred.await(enteredLogger);
          // The stream synchronously received the result, but its logger is held
          // before ordinary result projection can clear the active turn.
          const refused = yield* adapter
            .respondToUserInput(
              THREAD_ID,
              ApprovalRequestId.make(String(opened.value.requestId)),
              {},
              { "Choice?": "dismissed" },
            )
            .pipe(Effect.exit);
          assert.equal(refused._tag, "Failure");
          controller.abort();
          const resolved = yield* adapter.streamEvents.pipe(
            Stream.filter((event) => event.type === "user-input.resolved"),
            Stream.runHead,
          );
          if (resolved._tag !== "Some" || resolved.value.type !== "user-input.resolved")
            return assert.fail("Expected cancelled callback resolution");
          assert.deepEqual(resolved.value.payload, { answers: {}, cancelled: true });
          assert.deepEqual(yield* Effect.promise(() => permission), {
            behavior: "deny",
            message: "User cancelled tool execution.",
          });
        }).pipe(
          Effect.ensuring(Deferred.succeed(releaseLogger, undefined)),
          Effect.provide(harness.layer),
        );
      }),
  );

  for (const retirement of ["abort", "native-reinit"] as const) {
    it.effect(
      `does not publish submitted annotations when ${retirement} wins after response consumption`,
      () => {
        const harness = makeHarness();
        return Effect.gen(function* () {
          const clock = yield* Clock.Clock;
          const enteredStamp = yield* Deferred.make<void>();
          const releaseStamp = yield* Deferred.make<void>();
          let holdNextMillis = false;
          const gatedClock: Clock.Clock = {
            currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
            currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
            monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
            currentTimeNanos: clock.currentTimeNanos,
            monotonicTimeNanos: clock.monotonicTimeNanos,
            sleep: (duration) => clock.sleep(duration),
            currentTimeMillis: Effect.suspend(() => {
              if (!holdNextMillis) return clock.currentTimeMillis;
              holdNextMillis = false;
              return Deferred.succeed(enteredStamp, undefined).pipe(
                Effect.andThen(Deferred.await(releaseStamp)),
                Effect.andThen(clock.currentTimeMillis),
              );
            }),
          };
          yield* Effect.gen(function* () {
            const adapter = yield* ClaudeAdapter;
            yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "full-access" });
            yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);
            yield* adapter.sendTurn({ threadId: THREAD_ID, input: "Ask me", attachments: [] });
            yield* Stream.take(adapter.streamEvents, 1).pipe(Stream.runDrain);
            emitWorkflowFixtureInit(harness.query, "2.1.314", WORKFLOW_FIXTURE_SESSION_ID, [
              "ask_user_question_unanswered_v1",
            ]);
            yield* adapter.streamEvents.pipe(
              Stream.filter((event) => event.type === "session.configured"),
              Stream.runHead,
            );
            const controller = new AbortController();
            const permission = harness.getLastCreateQueryInput()!.options.canUseTool!(
              "AskUserQuestion",
              {
                questions: [{ question: "Choice?", header: "Choice", options: [] }],
              },
              {
                signal: controller.signal,
                toolUseID: `ask-final-${retirement}`,
                requestId: `native-final-${retirement}`,
              },
            );
            const opened = yield* adapter.streamEvents.pipe(
              Stream.filter((event) => event.type === "user-input.requested"),
              Stream.runHead,
            );
            if (opened._tag !== "Some" || opened.value.type !== "user-input.requested")
              return assert.fail("Expected native question callback");
            assert.equal(opened.value.payload.supportsUnanswered, true);
            // No native messages/telemetry are in flight here. The next effectful
            // millisecond read is this callback's final resolution stamp. Keep
            // the original Clock's sleep and unsafe/nanosecond instrumentation.
            holdNextMillis = true;
            yield* adapter.respondToUserInput(
              THREAD_ID,
              ApprovalRequestId.make(String(opened.value.requestId)),
              {},
              { "Choice?": "skipped" },
            );
            yield* Deferred.await(enteredStamp);
            if (retirement === "abort") controller.abort();
            else {
              emitWorkflowFixtureInit(harness.query, "2.1.314", WORKFLOW_FIXTURE_SESSION_ID, [
                "ask_user_question_unanswered_v1",
              ]);
              yield* adapter.streamEvents.pipe(
                Stream.filter((event) => event.type === "session.configured"),
                Stream.runHead,
              );
            }
            yield* Deferred.succeed(releaseStamp, undefined);
            const resolved = yield* adapter.streamEvents.pipe(
              Stream.filter((event) => event.type === "user-input.resolved"),
              Stream.runHead,
            );
            if (resolved._tag !== "Some" || resolved.value.type !== "user-input.resolved")
              return assert.fail("Expected cancelled callback resolution");
            assert.deepEqual(resolved.value.payload, { answers: {}, cancelled: true });
            assert.deepEqual(yield* Effect.promise(() => permission), {
              behavior: "deny",
              message: "User cancelled tool execution.",
            });
          }).pipe(
            Effect.ensuring(Deferred.succeed(releaseStamp, undefined)),
            Effect.provide(harness.layer),
            Effect.provideService(Clock.Clock, gatedClock),
          );
        });
      },
    );
  }

  for (const revoke of ["same-session-init", "foreign-session-init", "abort"] as const) {
    it.effect(`rejects stale unanswered authority after ${revoke}`, () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "full-access" });
        yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);
        yield* adapter.sendTurn({ threadId: THREAD_ID, input: "Ask me", attachments: [] });
        yield* Stream.take(adapter.streamEvents, 1).pipe(Stream.runDrain);
        emitWorkflowFixtureInit(harness.query, "2.1.314", WORKFLOW_FIXTURE_SESSION_ID, [
          "ask_user_question_unanswered_v1",
        ]);
        yield* adapter.streamEvents.pipe(
          Stream.filter((event) => event.type === "session.configured"),
          Stream.runHead,
        );
        const controller = new AbortController();
        const permission = harness.getLastCreateQueryInput()!.options.canUseTool!(
          "AskUserQuestion",
          {
            questions: [{ question: "Choice?", header: "Choice", options: [] }],
          },
          { signal: controller.signal, toolUseID: `ask-${revoke}`, requestId: `native-${revoke}` },
        );
        const opened = yield* adapter.streamEvents.pipe(
          Stream.filter((event) => event.type === "user-input.requested"),
          Stream.runHead,
        );
        if (opened._tag !== "Some" || opened.value.type !== "user-input.requested")
          return assert.fail("Expected native question callback");
        assert.equal(opened.value.payload.supportsUnanswered, true);
        if (revoke === "abort") controller.abort();
        else {
          emitWorkflowFixtureInit(
            harness.query,
            "2.1.314",
            revoke === "foreign-session-init"
              ? "71000000-0000-4000-8000-000000000199"
              : WORKFLOW_FIXTURE_SESSION_ID,
            ["ask_user_question_unanswered_v1"],
          );
          yield* adapter.streamEvents.pipe(
            Stream.filter((event) => event.type === "session.configured"),
            Stream.runHead,
          );
        }
        const rejected = yield* adapter
          .respondToUserInput(
            THREAD_ID,
            ApprovalRequestId.make(String(opened.value.requestId)),
            {},
            { "Choice?": "skipped" },
          )
          .pipe(Effect.exit);
        assert.equal(rejected._tag, "Failure");
        controller.abort();
        assert.deepEqual(yield* Effect.promise(() => permission), {
          behavior: "deny",
          message: "User cancelled tool execution.",
        });
      }).pipe(Effect.provide(harness.layer));
    });
  }

  it.effect("routes AskUserQuestion through user-input flow even in full-access mode", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      // In full-access mode, regular tools are auto-approved.
      // AskUserQuestion should still go through the user-input flow.
      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });

      yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);
      emitWorkflowFixtureInit(
        harness.query,
        "2.1.318",
        "71000000-0000-4000-8000-000000000244",
        [],
        "bypassPermissions",
      );
      yield* adapter.streamEvents.pipe(
        Stream.filter((event) => event.type === "session.configured"),
        Stream.runHead,
      );

      const createInput = harness.getLastCreateQueryInput();
      const canUseTool = createInput?.options.canUseTool;
      assert.equal(typeof canUseTool, "function");
      if (!canUseTool) {
        return;
      }

      const askInput = {
        questions: [
          {
            question: "Deploy to which env?",
            header: "Env",
            options: [
              { label: "Staging", description: "Staging environment" },
              { label: "Production", description: "Production environment" },
            ],
            multiSelect: false,
          },
        ],
      };

      const permissionPromise = canUseTool("AskUserQuestion", askInput, {
        signal: new AbortController().signal,
        toolUseID: "tool-ask-2",
        requestId: "permission-request-ask-2",
      });

      // Should still get user-input.requested even in full-access mode.
      const requestedEvent = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(requestedEvent._tag, "Some");
      if (requestedEvent._tag !== "Some" || requestedEvent.value.type !== "user-input.requested") {
        assert.fail("Expected user-input.requested event");
        return;
      }
      const requestId = requestedEvent.value.requestId;

      yield* adapter.respondToUserInput(session.threadId, ApprovalRequestId.make(requestId!), {
        "Deploy to which env?": "Staging",
      });

      // Drain the resolved event.
      yield* Stream.runHead(adapter.streamEvents);

      const permissionResult = yield* Effect.promise(() => permissionPromise);
      assert.equal((permissionResult as PermissionResult).behavior, "allow");
      const updatedInput = (permissionResult as { updatedInput: Record<string, unknown> })
        .updatedInput;
      assert.deepEqual(updatedInput.answers, { "Deploy to which env?": "Staging" });
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("denies AskUserQuestion when the waiting turn is aborted", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "approval-required",
      });

      yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);

      const createInput = harness.getLastCreateQueryInput();
      const canUseTool = createInput?.options.canUseTool;
      assert.equal(typeof canUseTool, "function");
      if (!canUseTool) {
        return;
      }

      const controller = new AbortController();
      const permissionPromise = canUseTool(
        "AskUserQuestion",
        {
          questions: [
            {
              question: "Continue?",
              header: "Continue",
              options: [{ label: "Yes", description: "Proceed" }],
              multiSelect: false,
            },
          ],
        },
        {
          signal: controller.signal,
          toolUseID: "tool-ask-abort",
          requestId: "permission-request-ask-abort",
        },
      );

      const requestedEvent = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(requestedEvent._tag, "Some");
      if (requestedEvent._tag !== "Some" || requestedEvent.value.type !== "user-input.requested") {
        assert.fail("Expected user-input.requested event");
        return;
      }
      assert.equal(requestedEvent.value.threadId, session.threadId);

      controller.abort();

      const resolvedEvent = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(resolvedEvent._tag, "Some");
      if (resolvedEvent._tag !== "Some" || resolvedEvent.value.type !== "user-input.resolved") {
        assert.fail("Expected user-input.resolved event");
        return;
      }
      assert.deepEqual(resolvedEvent.value.payload.answers, {});

      const permissionResult = yield* Effect.promise(() => permissionPromise);
      assert.deepEqual(permissionResult, {
        behavior: "deny",
        message: "User cancelled tool execution.",
      } satisfies PermissionResult);
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect("rejects pre-aborted Claude questions and approvals without waiting", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "approval-required",
      });
      yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);
      const canUseTool = harness.getLastCreateQueryInput()!.options.canUseTool!;
      const controller = new AbortController();
      controller.abort();
      for (const tool of ["AskUserQuestion", "Bash"]) {
        const result = yield* Effect.promise(() =>
          canUseTool(
            tool,
            {},
            { signal: controller.signal, toolUseID: "aborted", requestId: "aborted" },
          ),
        );
        assert.equal(result?.behavior, "deny");
      }
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("validates MCP form answers before consuming the Claude callback", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);
      const callback = harness.getLastCreateQueryInput()!.options.onElicitation!;
      const result = callback(
        {
          serverName: "mcp",
          message: "Choose",
          requestedSchema: {
            type: "object",
            properties: { enabled: { type: "boolean" }, count: { type: "integer", minimum: 1 } },
            required: ["enabled", "count"],
          },
        },
        { signal: new AbortController().signal, requestId: "native-form" },
      );
      const opened = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(opened._tag, "Some");
      if (opened._tag !== "Some" || opened.value.type !== "user-input.requested") return;
      assert.equal(opened.value.payload.interaction?.kind, "elicitation");
      assert.isUndefined(opened.value.raw);
      const id = ApprovalRequestId.make(String(opened.value.requestId));
      const invalid = yield* adapter
        .respondToUserInput(THREAD_ID, id, {
          __cafeInteraction: { action: "accept", content: { enabled: "true", count: 2 } },
        })
        .pipe(Effect.exit);
      assert.equal(invalid._tag, "Failure");
      yield* adapter.respondToUserInput(THREAD_ID, id, {
        __cafeInteraction: { action: "accept", content: { enabled: true, count: 2 } },
      });
      assert.deepEqual(yield* Effect.promise(() => result), {
        action: "accept",
        content: { enabled: true, count: 2 },
      });
      const closed = yield* Stream.runHead(adapter.streamEvents);
      assert.equal(closed._tag, "Some");
      if (closed._tag === "Some" && closed.value.type === "user-input.resolved")
        assert.deepEqual(closed.value.payload.answers, { __cafeInteraction: { action: "accept" } });
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("keeps MCP authorization URLs transient and revokes them on cancellation", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);
      const callback = harness.getLastCreateQueryInput()!.options.onElicitation!;
      const controller = new AbortController();
      const url = "https://auth.example.test/authorize?token=private-token";
      const result = callback(
        { serverName: "mcp", message: "Authenticate", mode: "url", url },
        { signal: controller.signal, requestId: "native-url" },
      );
      const opened = yield* Stream.runHead(adapter.streamEvents);
      if (opened._tag !== "Some" || opened.value.type !== "user-input.requested")
        return assert.fail("Expected elicitation request");
      assert.notInclude(encodeProviderJsonString(opened.value), "private-token");
      const id = ApprovalRequestId.make(String(opened.value.requestId));
      assert.equal(yield* adapter.resolveInteractionUrl!(THREAD_ID, id), url);
      controller.abort();
      assert.deepEqual(yield* Effect.promise(() => result), { action: "cancel" });
      assert.equal(
        (yield* adapter.resolveInteractionUrl!(THREAD_ID, id).pipe(Effect.exit))._tag,
        "Failure",
      );
      assert.deepEqual(
        yield* Effect.promise(() =>
          callback(
            { serverName: "mcp", message: "Bad", mode: "url", url: "javascript:alert(1)" },
            { signal: new AbortController().signal, requestId: "bad-url" },
          ),
        ),
        { action: "decline" },
      );
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect(
    "opens a fresh bounded MCP authorization callback after a prior authorization completes",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "approval-required" });
        yield* Stream.take(adapter.streamEvents, 3).pipe(Stream.runDrain);
        const callback = harness.getLastCreateQueryInput()!.options.onElicitation!;
        let previousRequestId: string | undefined;
        for (const scope of ["read", "read-write"]) {
          const url = `https://auth.example.test/authorize?scope=${scope}&token=private`;
          const pending = callback(
            { serverName: "mcp", message: "Authorize requested scopes", mode: "url", url },
            { signal: new AbortController().signal, requestId: `native-${scope}` },
          );
          const opened = yield* Stream.runHead(adapter.streamEvents);
          if (opened._tag !== "Some" || opened.value.type !== "user-input.requested")
            return assert.fail("Expected authorization callback");
          const id = ApprovalRequestId.make(String(opened.value.requestId));
          assert.notEqual(id, previousRequestId);
          assert.notInclude(encodeProviderJsonString(opened.value), "private");
          assert.equal(yield* adapter.resolveInteractionUrl!(THREAD_ID, id), url);
          yield* adapter.respondToUserInput(THREAD_ID, id, {
            __cafeInteraction: { action: "accept" },
          });
          assert.deepEqual(yield* Effect.promise(() => pending), { action: "accept" });
          yield* Stream.runHead(adapter.streamEvents);
          assert.equal(
            (yield* adapter.resolveInteractionUrl!(THREAD_ID, id).pipe(Effect.exit))._tag,
            "Failure",
          );
          previousRequestId = id;
        }
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "projects disclosed primary summaries and inspectable Bash results without opaque reasoning",
    () => {
      const nativeEvents: unknown[] = [];
      const harness = makeHarness({
        nativeEventLogger: {
          filePath: "memory://public-summary",
          write: (event) => {
            nativeEvents.push(event);
            return Effect.void;
          },
          close: () => Effect.void,
        },
      });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const collected = yield* adapter.streamEvents.pipe(
          Stream.takeUntil((event) => event.type === "turn.completed"),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "approval-required" });
        yield* adapter.sendTurn({ threadId: THREAD_ID, input: "Inspect", attachments: [] });
        const sessionId = "sdk-public-summary";
        const base = makeClaudeResponseLimitAssistant({ sessionId, text: "Public introduction." });
        harness.query.emit(base);
        const emit = (event: unknown, uuid: string) =>
          harness.query.emit({
            type: "stream_event",
            session_id: sessionId,
            uuid,
            parent_tool_use_id: null,
            event,
          } as unknown as SDKMessage);
        emit(
          { type: "message_start", message: { ...base.message, id: "api-summary", content: [] } },
          "summary-message",
        );
        emit(
          {
            type: "content_block_start",
            index: 0,
            content_block: { type: "thinking", thinking: "", signature: "OPAQUE_SIGNATURE" },
          },
          "summary-block",
        );
        const first = {
          type: "content_block_delta",
          index: 0,
          delta: { type: "thinking_delta", thinking: "Inspected " },
        };
        emit(first, "summary-first");
        emit(first, "summary-first"); // Exact wrapper replay cannot duplicate prose.
        emit(
          {
            type: "content_block_delta",
            index: 0,
            delta: { type: "thinking_delta", thinking: "adapter." },
          },
          "summary-second",
        );
        emit(
          {
            type: "content_block_delta",
            index: 0,
            delta: { type: "signature_delta", signature: "OPAQUE_SIGNATURE" },
          },
          "summary-signature",
        );
        const summary: SDKAssistantMessage = {
          ...base,
          uuid: "72000000-0000-4000-8000-000000000001",
          message: {
            ...base.message,
            id: "api-summary",
            content: [
              {
                type: "thinking",
                thinking: "Inspected adapter. Next tests.",
                signature: "OPAQUE_SIGNATURE",
              },
            ],
          },
        };
        harness.query.emit(summary);
        harness.query.emit(summary);
        harness.query.emit({
          ...summary,
          uuid: "72000000-0000-4000-8000-000000000002",
          message: {
            ...summary.message,
            content: [
              {
                type: "thinking",
                thinking: "Inspected adapter. Next tests. Forged later suffix.",
                signature: "OPAQUE_SIGNATURE",
              },
            ],
          },
        });
        emit(
          {
            type: "content_block_start",
            index: 1,
            content_block: {
              type: "tool_use",
              id: "bash-public",
              name: "Bash",
              input: { command: "corepack yarn test", description: "Verify the tests" },
            },
          },
          "bash-start",
        );
        harness.query.emit({
          type: "user",
          session_id: sessionId,
          uuid: "bash-result",
          parent_tool_use_id: null,
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "bash-public",
                is_error: true,
                content: "sk-ant-do-not-persist\u202e\u0000\n" + "x".repeat(3_000),
              },
            ],
          },
        } as unknown as SDKMessage);
        emit(
          {
            type: "content_block_start",
            index: 2,
            content_block: {
              type: "tool_use",
              id: "bash-controls",
              name: "Bash",
              input: { command: "\u202e".repeat(700), description: "\u202e".repeat(350) },
            },
          },
          "bash-controls-start",
        );
        harness.query.emit({
          type: "user",
          session_id: sessionId,
          uuid: "bash-controls-result",
          parent_tool_use_id: null,
          message: {
            role: "user",
            content: [
              { type: "tool_result", tool_use_id: "bash-controls", content: "\u202e".repeat(350) },
            ],
          },
        } as unknown as SDKMessage);
        harness.query.emit(makeSuccessfulClaudeResult(sessionId));
        const events = Array.from(yield* Fiber.join(collected));
        const summaries = events.filter(
          (
            event,
          ): event is Extract<ProviderRuntimeEvent, { type: "item.updated" | "item.completed" }> =>
            (event.type === "item.updated" || event.type === "item.completed") &&
            event.payload.itemType === "reasoning",
        );
        assert.equal(summaries.length, 2);
        assert.equal(summaries[0]?.payload.detail, "Inspected ");
        assert.equal(summaries[1]?.payload.detail, "Inspected adapter. Next tests.");
        assert.equal(summaries[0]?.itemId, summaries[1]?.itemId);
        assert.equal(summaries[0]?.createdAt, summaries[1]?.createdAt);
        assert.equal(summaries[0]?.raw, undefined);
        const started = events.find(
          (event) => event.type === "item.started" && event.itemId === "bash-public",
        );
        const completed = events.find(
          (event) => event.type === "item.completed" && event.itemId === "bash-public",
        );
        assert.equal(started?.type, "item.started");
        assert.equal(completed?.type, "item.completed");
        if (started?.type === "item.started" && completed?.type === "item.completed") {
          const startData = started.payload.data as Record<string, unknown>;
          const data = completed.payload.data as Record<string, unknown>;
          assert.equal(startData.commandInspectionVersion, 1);
          assert.deepEqual(startData.input, {
            command: "corepack yarn test",
            description: "Verify the tests",
          });
          assert.equal(data.outputTruncated, true);
          assert.equal((data.output as string).length <= 2_048, true);
          assert.equal((data.output as string).includes("sk-ant-do-not-persist"), false);
          assert.equal((data.output as string).includes("\\u202e\\u0000"), true);
          assert.equal(data.startedAt, started.createdAt);
          assert.equal(typeof data.completedAt, "string");
          assert.equal(typeof data.durationMs, "number");
          assert.equal(completed.payload.status, "failed");
        }
        assert.equal(
          events
            .filter(
              (event): event is Extract<ProviderRuntimeEvent, { type: "content.delta" }> =>
                event.type === "content.delta" && event.payload.streamKind === "assistant_text",
            )
            .map((event) => event.payload.delta)
            .join(""),
          "Public introduction.",
        );
        assert.equal(encodeProviderJsonString(events).includes("OPAQUE_SIGNATURE"), false);
        assert.equal(encodeProviderJsonString(nativeEvents).includes("OPAQUE_SIGNATURE"), false);
        const expanded = events.find(
          (event) => event.type === "item.completed" && event.itemId === "bash-controls",
        );
        assert.equal(expanded?.type, "item.completed");
        if (expanded?.type === "item.completed") {
          const data = expanded.payload.data as Record<string, unknown>;
          assert.equal(data.commandTruncated, true);
          assert.equal(data.descriptionTruncated, true);
          assert.equal(data.outputTruncated, true);
        }
        assert.equal(harness.createInputs.length, 1);
        assert.deepEqual(harness.query.setModelCalls, []);
        assert.deepEqual(harness.query.setPermissionModeCalls, []);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "admits new summary and inspection witnesses only for bounded native response ids",
    () => {
      const harness = makeHarness({ newQueryPerSession: true });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        let completedDeferred: Deferred.Deferred<void> | undefined;
        const turnEvents: ProviderRuntimeEvent[] = [];
        const recorder = yield* adapter.streamEvents.pipe(
          Stream.runForEach((event) => {
            turnEvents.push(event);
            if (event.type === "turn.completed" && completedDeferred)
              return Deferred.succeed(completedDeferred, undefined);
            return Effect.void;
          }),
          Effect.forkChild,
        );
        for (const nativeIdKind of ["empty", "overbound", "boundary"] as const) {
          completedDeferred = yield* Deferred.make<void>();
          turnEvents.length = 0;
          yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "approval-required" });
          const query = harness.queries.at(-1)!;
          yield* adapter.sendTurn({ threadId: THREAD_ID, input: "Inspect", attachments: [] });
          const sessionId = "sdk-response-id-boundary";
          const base = makeClaudeResponseLimitAssistant({ sessionId, text: "Intro" });
          const nativeId =
            nativeIdKind === "empty"
              ? ""
              : "n".repeat(nativeIdKind === "overbound" ? 1_025 : 1_024);
          query.emit(base);
          const emit = (event: unknown, uuid: string) =>
            query.emit({
              type: "stream_event",
              session_id: sessionId,
              uuid,
              parent_tool_use_id: null,
              event,
            } as unknown as SDKMessage);
          emit(
            { type: "message_start", message: { ...base.message, id: nativeId, content: [] } },
            "bounded-id-start",
          );
          emit(
            {
              type: "content_block_delta",
              index: 0,
              delta: { type: "thinking_delta", thinking: "Summary" },
            },
            "bounded-id-summary",
          );
          emit(
            {
              type: "content_block_delta",
              index: 1,
              delta: { type: "text_delta", text: "Ordinary answer" },
            },
            "bounded-id-text",
          );
          emit(
            {
              type: "content_block_start",
              index: 2,
              content_block: {
                type: "tool_use",
                id: "bounded-id-bash",
                name: "Bash",
                input: { command: "corepack yarn test" },
              },
            },
            "bounded-id-tool",
          );
          const snapshot: SDKAssistantMessage = {
            ...base,
            uuid: "72000000-0000-4000-8000-000000000006",
            message: {
              ...base.message,
              id: nativeId,
              content: [
                { type: "thinking", thinking: "Summary suffix", signature: "PRIVATE_SIGNATURE" },
                { type: "text", text: "Ordinary answer", citations: null },
                {
                  type: "tool_use",
                  id: "bounded-id-bash",
                  name: "Bash",
                  input: { command: "corepack yarn test" },
                },
              ],
            },
          };
          query.emit(snapshot);
          query.emit({
            type: "user",
            session_id: sessionId,
            uuid: "bounded-id-result",
            parent_tool_use_id: null,
            message: {
              role: "user",
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "bounded-id-bash",
                  content: "Ordinary tool output",
                },
              ],
            },
          } as unknown as SDKMessage);
          query.emit(makeSuccessfulClaudeResult(sessionId));
          yield* Deferred.await(completedDeferred);
          const events = [...turnEvents];
          const summaries = events.filter(
            (
              event,
            ): event is Extract<
              ProviderRuntimeEvent,
              { type: "item.updated" | "item.completed" }
            > =>
              (event.type === "item.updated" || event.type === "item.completed") &&
              event.payload.itemType === "reasoning",
          );
          const completed = events.find(
            (event) => event.type === "item.completed" && event.itemId === "bounded-id-bash",
          );
          assert.equal(completed?.type, "item.completed");
          if (completed?.type === "item.completed") {
            const data = completed.payload.data as Record<string, unknown>;
            assert.equal(
              data.commandInspectionVersion,
              nativeIdKind === "boundary" ? 1 : undefined,
            );
            assert.equal(
              data.output,
              nativeIdKind === "boundary" ? "Ordinary tool output" : undefined,
            );
          }
          assert.equal(summaries.length, nativeIdKind === "boundary" ? 2 : 0);
          if (nativeIdKind === "boundary")
            assert.equal(summaries.at(-1)?.payload.detail, "Summary suffix");
          assert.equal(
            events
              .filter(
                (event): event is Extract<ProviderRuntimeEvent, { type: "content.delta" }> =>
                  event.type === "content.delta" && event.payload.streamKind === "assistant_text",
              )
              .map((event) => event.payload.delta)
              .join(""),
            "IntroOrdinary answer",
          );
          assert.equal(
            events.find((event) => event.type === "turn.completed")?.payload.state,
            "completed",
          );
          yield* adapter.stopSession(THREAD_ID);
        }
        yield* Fiber.interrupt(recorder);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect("rejects colliding unowned Bash results before inspector mutation", () => {
    const harness = makeHarness({ newQueryPerSession: true });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      let completedDeferred: Deferred.Deferred<void> | undefined;
      const turnEvents: ProviderRuntimeEvent[] = [];
      const recorder = yield* adapter.streamEvents.pipe(
        Stream.runForEach((event) => {
          turnEvents.push(event);
          if (event.type === "turn.completed" && completedDeferred)
            return Deferred.succeed(completedDeferred, undefined);
          return Effect.void;
        }),
        Effect.forkChild,
      );
      for (const rebind of [false, true] as const) {
        completedDeferred = yield* Deferred.make<void>();
        turnEvents.length = 0;
        yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "approval-required" });
        const query = harness.queries.at(-1)!;
        yield* adapter.sendTurn({ threadId: THREAD_ID, input: "Inspect", attachments: [] });
        const sessionId = "sdk-owned-inspector-result";
        const base = makeClaudeResponseLimitAssistant({ sessionId, text: "Intro" });
        query.emit(base);
        for (const event of [
          {
            type: "message_start",
            message: { ...base.message, id: "api-owned-inspector", content: [] },
          },
          {
            type: "content_block_start",
            index: 0,
            content_block: {
              type: "tool_use",
              id: "owned-bash",
              name: "Bash",
              input: { command: "corepack yarn test" },
            },
          },
        ])
          query.emit({
            type: "stream_event",
            session_id: sessionId,
            uuid: "owned-inspector-stream",
            parent_tool_use_id: null,
            event,
          } as unknown as SDKMessage);
        const finalSessionId = rebind ? "rebound-inspector-session" : sessionId;
        if (rebind)
          query.emit({
            type: "system",
            subtype: "init",
            session_id: finalSessionId,
            uuid: "inspection-legitimate-rebind",
          } as unknown as SDKMessage);
        for (const invalidParent of rebind
          ? (["rebind-valid-old"] as const)
          : (["foreign-session", "child", "", false] as const)) {
          query.emit({
            type: "user",
            session_id:
              invalidParent === "foreign-session"
                ? "foreign-inspector-session"
                : invalidParent === "rebind-valid-old"
                  ? finalSessionId
                  : sessionId,
            uuid: `invalid-inspector-result-${String(invalidParent)}`,
            parent_tool_use_id:
              invalidParent === "foreign-session" || invalidParent === "rebind-valid-old"
                ? null
                : invalidParent,
            message: {
              role: "user",
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "owned-bash",
                  is_error: true,
                  content: "UNOWNED_OUTPUT",
                },
              ],
            },
          } as unknown as SDKMessage);
        }
        query.emit({
          type: "user",
          session_id: sessionId,
          uuid: "valid-inspector-result",
          parent_tool_use_id: null,
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "owned-bash", content: "Owned output" }],
          },
        } as unknown as SDKMessage);
        query.emit(makeSuccessfulClaudeResult(finalSessionId));
        yield* Deferred.await(completedDeferred);
        const events = [...turnEvents];
        const completed = events.filter(
          (event): event is Extract<ProviderRuntimeEvent, { type: "item.completed" }> =>
            event.type === "item.completed" && event.itemId === "owned-bash",
        );
        assert.equal(completed.length, 1);
        assert.equal(completed[0]?.payload.status, "completed");
        const data = completed[0]?.payload.data as Record<string, unknown>;
        assert.equal(data.output, "Owned output");
        assert.equal(data.commandInspectionVersion, 1);
        assert.equal(
          events.filter((event) => event.type === "thread.started").length,
          rebind ? 2 : 1,
        );
        assert.equal(encodeProviderJsonString(events).includes("UNOWNED_OUTPUT"), false);
        const session = (yield* adapter.listSessions())[0];
        const resumeCursor = session?.resumeCursor as { readonly resume?: string } | undefined;
        assert.equal(resumeCursor?.resume, finalSessionId);
        yield* adapter.stopSession(THREAD_ID);
      }
      yield* Fiber.interrupt(recorder);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect(
    "fails closed on summary retirement overflow without changing answers or limit guidance",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const collected = yield* adapter.streamEvents.pipe(
          Stream.takeUntil((event) => event.type === "turn.completed"),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "approval-required" });
        yield* adapter.sendTurn({ threadId: THREAD_ID, input: "Inspect", attachments: [] });
        const sessionId = "sdk-summary-retirement-overflow";
        const base = makeClaudeResponseLimitAssistant({ sessionId, text: "Preserved intro" });
        harness.query.emit(base);
        for (let index = 0; index < 65; index += 1)
          harness.query.emit({
            ...base,
            session_id: "foreign-summary-session",
            message: {
              ...base.message,
              id: `retired-summary-${index}`,
              content: [
                { type: "thinking", thinking: "Foreign summary", signature: "PRIVATE_SIGNATURE" },
              ],
            },
          });
        for (const event of [
          {
            type: "message_start",
            message: { ...base.message, id: "retired-summary-64", content: [] },
          },
          {
            type: "content_block_delta",
            index: 0,
            delta: { type: "thinking_delta", thinking: "REPLAYED_OLD_SUMMARY" },
          },
        ])
          harness.query.emit({
            type: "stream_event",
            session_id: sessionId,
            uuid: "retirement-replay",
            parent_tool_use_id: null,
            event,
          } as unknown as SDKMessage);
        harness.query.emit(
          makeClaudeResponseLimitAssistant({
            sessionId,
            text: "Private limit diagnostic",
            error: "max_output_tokens",
            uuid: "72000000-0000-4000-8000-000000000005",
          }),
        );
        harness.query.emit({
          ...makeSuccessfulClaudeResult(sessionId),
          is_error: true,
          result: "Native failed",
        });
        const events = Array.from(yield* Fiber.join(collected));
        assert.equal(
          events.some(
            (event) =>
              (event.type === "item.updated" || event.type === "item.completed") &&
              event.payload.itemType === "reasoning",
          ),
          false,
        );
        assert.equal(
          events.find((event) => event.type === "turn.completed")?.payload.errorMessage,
          CLAUDE_RESPONSE_LIMIT_MESSAGE,
        );
        assert.equal(
          events
            .filter(
              (event): event is Extract<ProviderRuntimeEvent, { type: "content.delta" }> =>
                event.type === "content.delta" && event.payload.streamKind === "assistant_text",
            )
            .map((event) => event.payload.delta)
            .join(""),
          "Preserved intro",
        );
        assert.equal(harness.createInputs.length, 1);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "keeps coalesced public summaries live beyond the refresh and text limits until Stop",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const initial = yield* Deferred.make<void>();
        const live = yield* Deferred.make<void>();
        const rolling = yield* Deferred.make<void>();
        const latest = yield* Deferred.make<void>();
        const events: ProviderRuntimeEvent[] = [];
        const collected = yield* adapter.streamEvents.pipe(
          Stream.takeUntil((event) => event.type === "turn.completed"),
          Stream.runForEach((event) =>
            Effect.gen(function* () {
              events.push(event);
              if (event.type === "item.updated" && event.payload.itemType === "reasoning") {
                if (event.payload.detail === "a") yield* Deferred.succeed(initial, undefined);
                if (event.payload.detail === "ab") yield* Deferred.succeed(live, undefined);
                if (event.payload.detail === "x".repeat(4_096))
                  yield* Deferred.succeed(rolling, undefined);
                if (event.payload.detail?.endsWith(" latest progress"))
                  yield* Deferred.succeed(latest, undefined);
              }
            }),
          ),
          Effect.forkChild,
        );
        yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "approval-required" });
        yield* adapter.sendTurn({ threadId: THREAD_ID, input: "Inspect", attachments: [] });
        const sessionId = "sdk-summary-live";
        const base = makeClaudeResponseLimitAssistant({ sessionId, text: "Answer intro" });
        harness.query.emit(base);
        const emit = (event: unknown, uuid: string) =>
          harness.query.emit({
            type: "stream_event",
            session_id: sessionId,
            parent_tool_use_id: null,
            uuid,
            event,
          } as unknown as SDKMessage);
        emit(
          { type: "message_start", message: { ...base.message, id: "api-live", content: [] } },
          "live-start",
        );
        emit(
          {
            type: "content_block_delta",
            index: 0,
            delta: { type: "thinking_delta", thinking: "a" },
          },
          "live-a",
        );
        yield* Deferred.await(initial);
        emit(
          {
            type: "content_block_delta",
            index: 0,
            delta: { type: "thinking_delta", thinking: "b" },
          },
          "live-b",
        );
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* TestClock.adjust(1_000);
        yield* Deferred.await(live);
        for (let index = 0; index < 32; index += 1) {
          emit(
            {
              type: "content_block_delta",
              index: 0,
              delta: { type: "thinking_delta", thinking: "c" },
            },
            `live-c-${index}`,
          );
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          yield* TestClock.adjust(1_000);
        }
        const liveSummaries = events.filter(
          (event): event is Extract<ProviderRuntimeEvent, { type: "item.updated" }> =>
            event.type === "item.updated" && event.payload.itemType === "reasoning",
        );
        assert.equal(liveSummaries.length, 34);
        assert.equal(liveSummaries.at(-1)?.payload.detail, "ab" + "c".repeat(32));
        emit(
          {
            type: "content_block_delta",
            index: 0,
            delta: { type: "thinking_delta", thinking: "x".repeat(5_000) },
          },
          "live-large",
        );
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* TestClock.adjust(1_000);
        yield* Deferred.await(rolling);
        emit(
          {
            type: "content_block_delta",
            index: 0,
            delta: { type: "thinking_delta", thinking: " latest progress" },
          },
          "live-latest",
        );
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* TestClock.adjust(1_000);
        yield* Deferred.await(latest);
        emit(
          {
            type: "content_block_delta",
            index: 0,
            delta: { type: "thinking_delta", thinking: "c" },
          },
          "live-c",
        );
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* adapter.stopSession(THREAD_ID);
        yield* Fiber.join(collected);
        const summaries = events.filter(
          (
            event,
          ): event is Extract<ProviderRuntimeEvent, { type: "item.updated" | "item.completed" }> =>
            (event.type === "item.updated" || event.type === "item.completed") &&
            event.payload.itemType === "reasoning",
        );
        assert.equal(summaries.at(-1)?.payload.detail, "x".repeat(4_079) + " latest progressc");
        assert.equal(summaries.filter((event) => event.type === "item.updated").length, 36);
        assert.equal(
          summaries.every((event) => (event.payload.detail?.length ?? 0) <= 4_096),
          true,
        );
        assert.deepEqual(summaries.at(-1)?.payload.data, {
          summaryVersion: 1,
          streamKind: "reasoning_summary_text",
          truncated: true,
        });
        assert.equal(summaries.at(-1)?.payload.status, "failed");
        assert.equal(
          events.find((event) => event.type === "turn.completed")?.payload.state,
          "interrupted",
        );
        assert.equal(
          events.some(
            (event) =>
              event.type === "content.delta" && event.payload.streamKind !== "assistant_text",
          ),
          false,
        );
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect("keeps summary snapshot fallback bounded and source-owned", () => {
    const harness = makeHarness({ newQueryPerSession: true });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      let completedDeferred: Deferred.Deferred<void> | undefined;
      const turnEvents: ProviderRuntimeEvent[] = [];
      const recorder = yield* adapter.streamEvents.pipe(
        Stream.runForEach((event) => {
          turnEvents.push(event);
          if (event.type === "turn.completed" && completedDeferred)
            return Deferred.succeed(completedDeferred, undefined);
          return Effect.void;
        }),
        Effect.forkChild,
      );
      for (const scenario of [
        "snapshot-only",
        "sequential-snapshots",
        "divergent",
        "reset",
        "mixed",
        "controls",
      ] as const) {
        completedDeferred = yield* Deferred.make<void>();
        turnEvents.length = 0;
        yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "approval-required" });
        const query = harness.queries.at(-1)!;
        yield* adapter.sendTurn({ threadId: THREAD_ID, input: "Inspect", attachments: [] });
        const sessionId = "sdk-summary-fallback";
        const base = makeClaudeResponseLimitAssistant({ sessionId, text: "Preserved intro" });
        if (scenario !== "mixed") query.emit(base);
        const emit = (event: unknown, uuid: string) =>
          query.emit({
            type: "stream_event",
            session_id: sessionId,
            parent_tool_use_id: null,
            uuid,
            event,
          } as unknown as SDKMessage);
        if (
          scenario !== "snapshot-only" &&
          scenario !== "sequential-snapshots" &&
          scenario !== "mixed"
        ) {
          emit(
            {
              type: "message_start",
              message: { ...base.message, id: "api-fallback", content: [] },
            },
            "fallback-start",
          );
          emit(
            {
              type: "content_block_delta",
              index: 0,
              delta: {
                type: "thinking_delta",
                thinking: scenario === "controls" ? "\u0001\u0085\u202e" : "a",
              },
            },
            "fallback-a",
          );
          if (scenario === "reset")
            query.emit({
              type: "conversation_reset",
              session_id: sessionId,
              uuid: "fallback-reset",
              new_conversation_id: sessionId,
            } as unknown as SDKMessage);
        }
        const text =
          scenario === "divergent"
            ? "different"
            : scenario === "controls"
              ? "\u0001\u0085\u202e"
              : "ab";
        const snapshot: SDKAssistantMessage = {
          ...base,
          uuid: "72000000-0000-4000-8000-000000000003",
          message: {
            ...base.message,
            id: "api-fallback",
            content: [
              { type: "thinking", thinking: text, signature: "PRIVATE_SIGNATURE" },
              ...(scenario === "mixed"
                ? [{ type: "text" as const, text: "Preserved mixed answer", citations: null }]
                : []),
            ],
          },
        };
        query.emit(snapshot);
        query.emit(snapshot);
        if (scenario === "sequential-snapshots")
          query.emit({
            ...snapshot,
            uuid: "72000000-0000-4000-8000-000000000004",
            message: {
              ...snapshot.message,
              id: "api-second-fallback",
              content: [
                {
                  type: "thinking",
                  thinking: "Next public summary",
                  signature: "PRIVATE_SIGNATURE",
                },
              ],
            },
          });
        query.emit(makeSuccessfulClaudeResult(sessionId));
        yield* Deferred.await(completedDeferred);
        const events = [...turnEvents];
        const summaries = events.filter(
          (
            event,
          ): event is Extract<ProviderRuntimeEvent, { type: "item.updated" | "item.completed" }> =>
            (event.type === "item.updated" || event.type === "item.completed") &&
            event.payload.itemType === "reasoning",
        );
        const terminal = summaries.filter((event) => event.type === "item.completed");
        if (scenario === "controls") assert.equal(summaries.length, 0);
        else if (scenario === "sequential-snapshots") {
          assert.equal(terminal.length, 2);
          assert.equal(terminal[1]?.payload.detail, "Next public summary");
        } else if (scenario === "mixed") {
          assert.equal(summaries.length, 0);
          assert.equal(
            events
              .filter((event) => event.type === "content.delta")
              .map((event) => event.payload.delta)
              .join(""),
            "Preserved mixed answer",
          );
        } else if (scenario === "snapshot-only") {
          assert.equal(terminal.at(-1)?.payload.detail, "ab");
          assert.equal(terminal.length <= 2, true);
        } else {
          assert.equal(
            terminal.some((event) => event.payload.detail === "a"),
            true,
          );
          assert.equal(
            terminal.some((event) => event.payload.detail === "ab"),
            false,
          );
        }
        assert.equal(encodeProviderJsonString(events).includes("PRIVATE_SIGNATURE"), false);
        yield* adapter.stopSession(THREAD_ID);
      }
      yield* Fiber.interrupt(recorder);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("does not promote unowned summary or Bash inspection", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const collected = yield* adapter.streamEvents.pipe(
        Stream.takeUntil((event) => event.type === "turn.completed"),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "approval-required" });
      yield* adapter.sendTurn({ threadId: THREAD_ID, input: "Inspect", attachments: [] });
      const sessionId = "sdk-unowned-summary";
      const base = makeClaudeResponseLimitAssistant({ sessionId, text: "Preserved answer" });
      harness.query.emit(base);
      for (const parent of ["child-native", "", false, null] as const) {
        const sourceSession = parent === null ? "foreign-session" : sessionId;
        for (const event of [
          {
            type: "message_start",
            message: { ...base.message, id: `api-unowned-${String(parent)}`, content: [] },
          },
          {
            type: "content_block_delta",
            index: 0,
            delta: { type: "thinking_delta", thinking: "PRIVATE_CHILD_SUMMARY" },
          },
          {
            type: "content_block_start",
            index: 1,
            content_block: {
              type: "tool_use",
              name: "Bash",
              id: `bash-unowned-${String(parent)}`,
              input: { command: "private child command" },
            },
          },
        ])
          harness.query.emit({
            type: "stream_event",
            session_id: sourceSession,
            uuid: `unowned-frame-${String(parent)}`,
            parent_tool_use_id: parent,
            event,
          } as unknown as SDKMessage);
        harness.query.emit({
          type: "user",
          session_id: sourceSession,
          uuid: `unowned-result-${String(parent)}`,
          parent_tool_use_id: parent,
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: `bash-unowned-${String(parent)}`,
                content: "PRIVATE_CHILD_OUTPUT",
              },
            ],
          },
        } as unknown as SDKMessage);
      }
      harness.query.emit(makeSuccessfulClaudeResult(sessionId));
      const events = Array.from(yield* Fiber.join(collected));
      assert.equal(
        events.some(
          (event) =>
            (event.type === "item.updated" || event.type === "item.completed") &&
            event.payload.itemType === "reasoning",
        ),
        false,
      );
      for (const event of events)
        if (
          event.type === "item.started" ||
          event.type === "item.updated" ||
          event.type === "item.completed"
        ) {
          const data = event.payload.data as Record<string, unknown> | undefined;
          assert.notEqual(data?.commandInspectionVersion, 1);
          assert.equal(data?.output, undefined);
        }
    }).pipe(Effect.provide(harness.layer));
  });

  for (const source of ["assistant", "notice", "stream", "result", "none"] as const) {
    it.effect(`keeps a Claude refusal private and reports the ${source} key once`, () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const collected = yield* adapter.streamEvents.pipe(
          Stream.takeUntil((event) => event.type === "turn.completed"),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "approval-required" });
        const turn = yield* adapter.sendTurn({
          threadId: THREAD_ID,
          input: "Fixture",
          attachments: [],
        });
        const sessionId = "sdk-refusal";
        emitWorkflowFixtureInit(harness.query, "2.1.353", sessionId);
        const privateText = "API Error: synthetic safeguard detail [cyber] private-request-id";
        const assistant = makeClaudeResponseLimitAssistant({
          sessionId,
          userMessageUuid: turn.turnId,
          text: privateText,
          error: "invalid_request",
        });
        const notice = {
          type: "system",
          subtype: "model_refusal_no_fallback",
          session_id: sessionId,
          uuid: "71000000-0000-4000-8000-000000000085",
          refused_user_message_uuid: turn.turnId,
          original_model: "claude-opus-5-6",
          request_id: "private-request-id",
          api_refusal_category: source === "notice" ? "frontier_llm" : null,
          api_refusal_explanation: "private explanation",
          content: privateText,
        } satisfies Extract<SDKMessage, { subtype: "model_refusal_no_fallback" }>;
        harness.query.emit({
          ...notice,
          refused_user_message_uuid: "71000000-0000-4000-8000-000000000087",
          api_refusal_category: "cyber",
        });
        if (source !== "assistant") harness.query.emit(notice);
        const details = {
          ...makeClaudeRefusalDetails("frontier_llm"),
          explanation: "private explanation",
        };
        const synthetic: SDKAssistantMessage = {
          ...assistant,
          message: {
            ...assistant.message,
            model: "<synthetic>",
            stop_reason: "refusal",
            stop_details: source === "assistant" ? details : null,
          },
        };
        harness.query.emit(synthetic);
        harness.query.emit(synthetic);
        if (source === "stream")
          harness.query.emit(makeClaudeRefusalDelta(sessionId, "frontier_llm"));
        harness.query.emit({
          ...makeSuccessfulClaudeResult(sessionId),
          is_error: source !== "none",
          result: privateText,
          stop_reason: "refusal",
          ...(source === "result" ? { stop_details: details } : {}),
          user_message_uuid: turn.turnId,
        });
        const events = Array.from(yield* Fiber.join(collected));
        const terminal = events.find((event) => event.type === "turn.completed");
        assert.equal(terminal?.payload.state, "failed");
        assert.equal(terminal?.payload.stopReason, "refusal");
        const key = source === "none" ? undefined : "frontier_llm";
        assert.isFalse(encodeProviderJsonString(events).includes(fixtureCreditToken));
        assert.isFalse(
          encodeProviderJsonString(yield* adapter.readThread(THREAD_ID)).includes(
            fixtureCreditToken,
          ),
        );
        assert.equal(terminal?.payload.errorMessage, key ? `[${key}]` : "Claude turn failed.");
        assert.equal(events.filter((event) => event.diagnostic !== undefined).length, 1);
        assert.equal(terminal?.diagnostic?.snapshot.message, privateText);
        assert.equal(
          terminal?.diagnostic?.snapshot.json.includes("frontier_llm"),
          key !== undefined,
        );
        assert.equal(
          events.some(
            (event) =>
              event.type === "content.delta" ||
              (event.type === "item.completed" && event.payload.itemType === "assistant_message") ||
              (event.type === "runtime.warning" && event.payload.message === privateText),
          ),
          false,
        );
        assert.equal(
          encodeProviderJsonString(yield* adapter.readThread(THREAD_ID)).includes(privateText),
          false,
        );
        assert.deepEqual(harness.query.setModelCalls, []);
        yield* adapter.stopSession(THREAD_ID);
      }).pipe(Effect.provide(harness.layer));
    });
  }

  it.effect(
    "keeps a successful Claude reply after a refused attempt and ignores quoted refusal prose",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const collected = yield* adapter.streamEvents.pipe(
          Stream.takeUntil((event) => event.type === "turn.completed"),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "approval-required" });
        yield* adapter.sendTurn({ threadId: THREAD_ID, input: "Fixture", attachments: [] });
        const sessionId = "sdk-refusal-recovery";
        emitWorkflowFixtureInit(harness.query, "2.1.353", sessionId);
        const error = makeClaudeResponseLimitAssistant({
          sessionId,
          text: "private refusal",
          error: "invalid_request",
        });
        const refused: SDKAssistantMessage = {
          ...error,
          message: {
            ...error.message,
            stop_reason: "refusal",
            stop_details: makeClaudeRefusalDetails("bio"),
          },
        };
        harness.query.emit({ ...refused, session_id: "foreign-session" });
        harness.query.emit(makeClaudeRefusalDelta("foreign-session", "cyber"));
        harness.query.emit({
          ...makeSuccessfulClaudeResult("foreign-session"),
          is_error: true,
          stop_reason: "refusal",
          result: "foreign refusal",
        });
        harness.query.emit(refused);
        const answer = "The log says API Error: safeguards flagged [frontier_llm]";
        harness.query.emit(
          makeClaudeResponseLimitAssistant({
            sessionId,
            text: answer,
            uuid: "71000000-0000-4000-8000-000000000088",
          }),
        );
        harness.query.emit({ ...makeSuccessfulClaudeResult(sessionId), result: answer });
        const events = Array.from(yield* Fiber.join(collected));
        assert.equal(
          events.some(
            (event) =>
              event.type === "thread.started" &&
              event.payload.providerThreadId === "foreign-session",
          ),
          false,
        );
        assert.equal(
          events.find((event) => event.type === "turn.completed")?.payload.state,
          "completed",
        );
        assert.equal(
          events.some((event) => event.diagnostic !== undefined),
          false,
        );
        assert.deepEqual(
          events
            .filter((event) => event.type === "content.delta")
            .map((event) => event.payload.delta),
          [answer],
        );
        yield* adapter.stopSession(THREAD_ID);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "preserves partial Claude output and authoritative usage when a typed response limit settles",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const collected = yield* adapter.streamEvents.pipe(
          Stream.takeUntil((event) => event.type === "turn.completed"),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "approval-required" });
        const turn = yield* adapter.sendTurn({
          threadId: THREAD_ID,
          input: "Complete the existing analysis",
          attachments: [],
        });
        const iterator = harness.getLastCreateQueryInput()?.prompt[Symbol.asyncIterator]();
        if (!iterator) return assert.fail("Expected the existing SDK prompt stream");
        const initialPrompt = yield* Effect.promise(() => iterator.next());
        assert.equal(initialPrompt.done, false);
        // A pending read resolves to a value if any code silently sends another
        // paid prompt. Stop only closes it after the terminal result is checked.
        const possibleUnsolicitedPrompt = iterator.next();
        const nativeSessionId = "sdk-response-limit-preservation";
        const intro = makeClaudeResponseLimitAssistant({
          sessionId: nativeSessionId,
          text: "Public introduction.",
          uuid: "71000000-0000-4000-8000-000000000031",
        });
        harness.query.emit(intro);
        const partial = makeClaudeResponseLimitAssistant({
          sessionId: nativeSessionId,
          text: "Received partial answer",
          uuid: "71000000-0000-4000-8000-000000000032",
        });
        const streamEvents: Array<Extract<SDKMessage, { type: "stream_event" }>["event"]> = [
          { type: "message_start", message: { ...partial.message, content: [] } },
          {
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "", citations: null },
          },
          {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "Received partial answer" },
          },
        ];
        for (const event of streamEvents) {
          harness.query.emit({
            type: "stream_event",
            session_id: nativeSessionId,
            uuid: "71000000-0000-4000-8000-000000000033",
            parent_tool_use_id: null,
            event,
          });
        }
        const nativeError = "PRIVATE_NATIVE_LIMIT_DIAGNOSTIC";
        const limit = makeClaudeResponseLimitAssistant({
          sessionId: nativeSessionId,
          text: nativeError,
          error: "max_output_tokens",
          uuid: "71000000-0000-4000-8000-000000000034",
          userMessageUuid: turn.turnId,
        });
        harness.query.emit(limit);
        harness.query.emit(limit);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        const active = (yield* adapter.listSessions())[0];
        assert.equal(active?.status, "running");
        assert.equal(active?.activeTurnId, turn.turnId);
        const result: SDKResultSuccess = {
          ...makeSuccessfulClaudeResult(nativeSessionId),
          is_error: true,
          result: nativeError,
          stop_reason: "max_tokens",
          user_message_uuid: turn.turnId,
          usage: { ...makeSuccessfulClaudeResult(nativeSessionId).usage, output_tokens: 64_000 },
        };
        harness.query.emit(result);
        const events = Array.from(yield* Fiber.join(collected));
        assert.equal(
          events
            .filter((event) => event.type === "content.delta")
            .map((event) => event.payload.delta)
            .join(""),
          "Public introduction.Received partial answer",
        );
        assert.equal(
          events.filter(
            (event) =>
              event.type === "item.completed" && event.payload.itemType === "assistant_message",
          ).length,
          2,
        );
        const completed = events.find((event) => event.type === "turn.completed");
        assert.equal(completed?.turnId, turn.turnId);
        assert.equal(completed?.payload.state, "failed");
        assert.equal(completed?.payload.errorMessage, CLAUDE_RESPONSE_LIMIT_MESSAGE);
        assert.deepEqual(completed?.payload.usage, result.usage);
        assert.equal(completed?.payload.stopReason, "max_tokens");
        assert.equal(events.filter((event) => event.type === "turn.completed").length, 1);
        const runtimeError = events.find((event) => event.type === "runtime.error");
        assert.equal(runtimeError?.payload.message, CLAUDE_RESPONSE_LIMIT_MESSAGE);
        const snapshot = yield* adapter.readThread(THREAD_ID);
        assert.equal(encodeProviderJsonString(snapshot).includes(nativeError), false);
        assert.equal(snapshot.turns[0]?.id, turn.turnId);
        const ready = (yield* adapter.listSessions())[0];
        assert.equal(ready?.status, "ready");
        assert.equal(ready?.activeTurnId, undefined);
        assert.equal(
          (ready?.resumeCursor as { readonly resume?: string } | undefined)?.resume,
          nativeSessionId,
        );
        assert.equal(harness.createInputs.length, 1);
        assert.deepEqual(harness.query.setModelCalls, []);
        assert.deepEqual(harness.query.setPermissionModeCalls, []);
        assert.deepEqual(harness.query.setMaxThinkingTokensCalls, []);
        yield* adapter.stopSession(THREAD_ID);
        assert.equal((yield* Effect.promise(() => possibleUnsolicitedPrompt)).done, true);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "does not borrow a Claude response-limit category from prose, child, foreign or pre-init frames",
    () => {
      const harness = makeHarness({ newQueryPerSession: true });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        let completedDeferred: Deferred.Deferred<void> | undefined;
        const turnEvents: ProviderRuntimeEvent[] = [];
        const recorder = yield* adapter.streamEvents.pipe(
          Stream.runForEach((event) => {
            turnEvents.push(event);
            if (event.type === "turn.completed" && completedDeferred)
              return Deferred.succeed(completedDeferred, undefined);
            return Effect.void;
          }),
          Effect.forkChild,
        );
        for (const preInit of [true, false] as const) {
          completedDeferred = yield* Deferred.make<void>();
          turnEvents.length = 0;
          yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "approval-required" });
          const query = harness.queries.at(-1)!;
          yield* adapter.sendTurn({ threadId: THREAD_ID, input: "Analyze", attachments: [] });
          const nativeSessionId = "sdk-response-limit-rejection";
          if (!preInit) {
            query.emit(
              makeClaudeResponseLimitAssistant({
                sessionId: nativeSessionId,
                text: "Received text",
              }),
            );
            for (const ignored of [
              "prose",
              "child",
              "blank-parent",
              "foreign-session",
              "foreign-prompt",
            ] as const) {
              query.emit(
                makeClaudeResponseLimitAssistant({
                  sessionId: ignored === "foreign-session" ? "sdk-foreign-limit" : nativeSessionId,
                  text: "Claude's response exceeded the 64000 output token maximum.",
                  uuid: `71000000-0000-4000-8000-00000000003${ignored.length}`,
                  ...(ignored !== "prose" ? { error: "max_output_tokens" } : {}),
                  ...(ignored === "child" ? { parentToolUseId: "synthetic-agent-call" } : {}),
                  ...(ignored === "blank-parent" ? { parentToolUseId: " " } : {}),
                  ...(ignored === "foreign-prompt"
                    ? { userMessageUuid: "71000000-0000-4000-8000-000000000099" }
                    : {}),
                }),
              );
            }
          } else {
            query.emit(
              makeClaudeResponseLimitAssistant({
                sessionId: nativeSessionId,
                text: "Claude's response exceeded the 64000 output token maximum.",
                uuid: "71000000-0000-4000-8000-000000000035",
                error: "max_output_tokens",
              }),
            );
          }
          query.emit({
            ...makeSuccessfulClaudeResult(nativeSessionId),
            is_error: true,
            result: "Unrelated failure",
          });
          yield* Deferred.await(completedDeferred);
          const events = [...turnEvents];
          const completed = events.find((event) => event.type === "turn.completed");
          assert.equal(completed?.payload.state, "failed");
          assert.equal(completed?.payload.errorMessage, "Unrelated failure");
          assert.equal(
            events.some(
              (event) =>
                event.type === "runtime.error" &&
                event.payload.message === CLAUDE_RESPONSE_LIMIT_MESSAGE,
            ),
            false,
          );
          assert.equal(
            events.some(
              (event) =>
                event.type === "thread.started" &&
                event.payload.providerThreadId === "sdk-foreign-limit",
            ),
            false,
          );
          if (!preInit) {
            assert.equal(
              events.some((event) => event.type === "task.progress"),
              true,
            );
          }
          yield* adapter.stopSession(THREAD_ID);
        }
        yield* Fiber.interrupt(recorder);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect("retains exact Claude response-limit evidence across reordered frames", () => {
    const harness = makeHarness({ newQueryPerSession: true });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      let completedDeferred: Deferred.Deferred<void> | undefined;
      const turnEvents: ProviderRuntimeEvent[] = [];
      const recorder = yield* adapter.streamEvents.pipe(
        Stream.runForEach((event) => {
          turnEvents.push(event);
          if (event.type === "turn.completed" && completedDeferred)
            return Deferred.succeed(completedDeferred, undefined);
          return Effect.void;
        }),
        Effect.forkChild,
      );
      for (const reordered of ["completed-command-first", "replayed-text"] as const) {
        completedDeferred = yield* Deferred.make<void>();
        turnEvents.length = 0;
        yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "approval-required" });
        const query = harness.queries.at(-1)!;
        const turn = yield* adapter.sendTurn({
          threadId: THREAD_ID,
          input: "Analyze",
          attachments: [],
        });
        const nativeSessionId = "sdk-response-limit-reordered";
        const intro = makeClaudeResponseLimitAssistant({
          sessionId: nativeSessionId,
          text: "Received text",
        });
        query.emit(intro);
        query.emit(
          makeClaudeResponseLimitAssistant({
            sessionId: nativeSessionId,
            text: "Native limit diagnostic",
            error: "max_output_tokens",
            uuid: "71000000-0000-4000-8000-000000000041",
            userMessageUuid: turn.turnId,
          }),
        );
        if (reordered === "replayed-text") {
          query.emit(intro);
        } else {
          query.emit({
            type: "command_lifecycle",
            command_uuid: turn.turnId,
            state: "completed",
            session_id: nativeSessionId,
            uuid: "71000000-0000-4000-8000-000000000042",
          } as unknown as SDKMessage);
        }
        query.emit({
          ...makeSuccessfulClaudeResult(nativeSessionId),
          is_error: true,
          result: "Native limit diagnostic",
          user_message_uuid: turn.turnId,
        });
        yield* Deferred.await(completedDeferred);
        const events = [...turnEvents];
        const completed = events.find((event) => event.type === "turn.completed");
        assert.equal(completed?.payload.errorMessage, CLAUDE_RESPONSE_LIMIT_MESSAGE);
        assert.equal(events.filter((event) => event.type === "content.delta").length, 1);
        assert.equal(events.filter((event) => event.type === "turn.completed").length, 1);
        yield* adapter.stopSession(THREAD_ID);
      }
      yield* Fiber.interrupt(recorder);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect(
    "does not attribute a foreign correlated result to the Claude response-limit witness",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const collected = yield* adapter.streamEvents.pipe(
          Stream.takeUntil((event) => event.type === "turn.completed"),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "approval-required" });
        const turn = yield* adapter.sendTurn({
          threadId: THREAD_ID,
          input: "Analyze",
          attachments: [],
        });
        const nativeSessionId = "sdk-response-limit-result-correlation";
        harness.query.emit(
          makeClaudeResponseLimitAssistant({ sessionId: nativeSessionId, text: "Received text" }),
        );
        harness.query.emit(
          makeClaudeResponseLimitAssistant({
            sessionId: nativeSessionId,
            text: "Native limit diagnostic",
            error: "max_output_tokens",
            uuid: "71000000-0000-4000-8000-000000000043",
            userMessageUuid: turn.turnId,
          }),
        );
        // A foreign stamp cannot borrow the captured category. Keep ordinary
        // queue/result semantics, then settle the actual owned prompt normally.
        harness.query.emit({
          ...makeSuccessfulClaudeResult(nativeSessionId),
          is_error: true,
          result: "Foreign correlated error",
          user_message_uuid: "71000000-0000-4000-8000-000000000099",
        });
        harness.query.emit({
          ...makeSuccessfulClaudeResult(nativeSessionId),
          is_error: true,
          result: "Owned unrelated error",
          user_message_uuid: turn.turnId,
        });
        const events = Array.from(yield* Fiber.join(collected));
        const completed = events.find((event) => event.type === "turn.completed");
        assert.equal(completed?.payload.errorMessage, "Owned unrelated error");
        assert.equal(
          events.some(
            (event) =>
              event.type === "runtime.warning" &&
              JSON.stringify(event.payload.detail).includes(CLAUDE_RESPONSE_LIMIT_MESSAGE),
          ),
          false,
        );
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "retires Claude response-limit evidence at native rebind and conversation reset",
    () => {
      const harness = makeHarness({ newQueryPerSession: true });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        let completedDeferred: Deferred.Deferred<void> | undefined;
        const turnEvents: ProviderRuntimeEvent[] = [];
        const recorder = yield* adapter.streamEvents.pipe(
          Stream.runForEach((event) => {
            turnEvents.push(event);
            if (event.type === "turn.completed" && completedDeferred)
              return Deferred.succeed(completedDeferred, undefined);
            return Effect.void;
          }),
          Effect.forkChild,
        );
        for (const boundary of ["native-rebind", "conversation-reset"] as const) {
          completedDeferred = yield* Deferred.make<void>();
          turnEvents.length = 0;
          yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "approval-required" });
          const query = harness.queries.at(-1)!;
          const turn = yield* adapter.sendTurn({
            threadId: THREAD_ID,
            input: "Analyze",
            attachments: [],
          });
          const nativeSessionId = "sdk-response-limit-old-conversation";
          query.emit(
            makeClaudeResponseLimitAssistant({ sessionId: nativeSessionId, text: "Received text" }),
          );
          query.emit(
            makeClaudeResponseLimitAssistant({
              sessionId: nativeSessionId,
              text: "Native limit diagnostic",
              error: "max_output_tokens",
              uuid: "71000000-0000-4000-8000-000000000045",
              userMessageUuid: turn.turnId,
            }),
          );
          if (boundary === "native-rebind") {
            query.emit({
              type: "system",
              subtype: "informational",
              content: "New native conversation",
              level: "info",
              session_id: "sdk-response-limit-new-conversation",
              uuid: "71000000-0000-4000-8000-000000000046",
            });
          } else {
            query.emit({
              type: "conversation_reset",
              new_conversation_id: "71000000-0000-4000-8000-000000000047",
              session_id: nativeSessionId,
              uuid: "71000000-0000-4000-8000-000000000048",
            });
          }
          query.emit({
            ...makeSuccessfulClaudeResult(nativeSessionId),
            is_error: true,
            result: "Later unrelated error",
            user_message_uuid: turn.turnId,
          });
          yield* Deferred.await(completedDeferred);
          const events = [...turnEvents];
          const completed = events.find((event) => event.type === "turn.completed");
          assert.equal(completed?.payload.errorMessage, "Later unrelated error");
          assert.equal(events.filter((event) => event.type === "turn.completed").length, 1);
          yield* adapter.stopSession(THREAD_ID);
        }
        yield* Fiber.interrupt(recorder);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "settles later Claude completion or failure without a stale response-limit marker",
    () => {
      const harness = makeHarness({ newQueryPerSession: true });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        let completedDeferred: Deferred.Deferred<void> | undefined;
        const turnEvents: ProviderRuntimeEvent[] = [];
        const recorder = yield* adapter.streamEvents.pipe(
          Stream.runForEach((event) => {
            turnEvents.push(event);
            if (event.type === "turn.completed" && completedDeferred)
              return Deferred.succeed(completedDeferred, undefined);
            return Effect.void;
          }),
          Effect.forkChild,
        );
        for (const recovery of ["success", "new-request-failure", "new-block-failure"] as const) {
          completedDeferred = yield* Deferred.make<void>();
          turnEvents.length = 0;
          yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "approval-required" });
          const query = harness.queries.at(-1)!;
          yield* adapter.sendTurn({ threadId: THREAD_ID, input: "Analyze", attachments: [] });
          const nativeSessionId = "sdk-response-limit-recovered";
          query.emit(
            makeClaudeResponseLimitAssistant({ sessionId: nativeSessionId, text: "Received text" }),
          );
          query.emit(
            makeClaudeResponseLimitAssistant({
              sessionId: nativeSessionId,
              text: "Native limit diagnostic",
              error: "max_output_tokens",
              uuid: "71000000-0000-4000-8000-000000000036",
            }),
          );
          const later = makeClaudeResponseLimitAssistant({
            sessionId: nativeSessionId,
            text: "Recovered answer",
            uuid: "71000000-0000-4000-8000-000000000037",
          });
          if (recovery === "new-request-failure") {
            query.emit({
              type: "stream_event",
              session_id: nativeSessionId,
              uuid: "71000000-0000-4000-8000-000000000038",
              parent_tool_use_id: null,
              event: { type: "message_start", message: { ...later.message, content: [] } },
            });
          } else if (recovery === "new-block-failure") {
            query.emit(later);
          }
          query.emit({
            ...makeSuccessfulClaudeResult(nativeSessionId),
            is_error: recovery !== "success",
            result: recovery === "success" ? "Recovered answer" : "Later unrelated error",
          });
          yield* Deferred.await(completedDeferred);
          const events = [...turnEvents];
          const completed = events.find((event) => event.type === "turn.completed");
          assert.equal(completed?.payload.state, recovery === "success" ? "completed" : "failed");
          assert.equal(
            completed?.payload.errorMessage,
            recovery === "success" ? undefined : "Later unrelated error",
          );
          assert.equal(
            events.some(
              (event) =>
                event.type === "content.delta" && event.payload.delta === "Native limit diagnostic",
            ),
            false,
          );
          yield* adapter.stopSession(THREAD_ID);
        }
        yield* Fiber.interrupt(recorder);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect("keeps accepted Claude follow-ups active and resets the response-limit segment", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;
      const collected = yield* adapter.streamEvents.pipe(
        Stream.takeUntil((event) => event.type === "turn.completed"),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "approval-required" });
      const turn = yield* adapter.sendTurn({
        threadId: THREAD_ID,
        input: "Analyze",
        attachments: [],
      });
      yield* adapter.steerTurn({
        threadId: THREAD_ID,
        expectedTurnId: turn.turnId,
        input: "Also review the edge case",
        attachments: [],
      });
      const prompts = yield* Effect.promise(() =>
        readPromptMessages(harness.getLastCreateQueryInput(), 2),
      );
      const firstPromptUuid = prompts[0]?.uuid;
      const followUpPromptUuid = prompts[1]?.uuid;
      if (!firstPromptUuid || !followUpPromptUuid)
        return assert.fail("Expected both owned prompt UUIDs");
      const nativeSessionId = "sdk-response-limit-queued";
      harness.query.emit(
        makeClaudeResponseLimitAssistant({ sessionId: nativeSessionId, text: "Received text" }),
      );
      harness.query.emit(
        makeClaudeResponseLimitAssistant({
          sessionId: nativeSessionId,
          text: "Native limit diagnostic",
          error: "max_output_tokens",
          uuid: "71000000-0000-4000-8000-000000000039",
        }),
      );
      harness.query.emit({
        ...makeSuccessfulClaudeResult(nativeSessionId),
        is_error: true,
        result: "Native limit diagnostic",
        user_message_uuid: firstPromptUuid,
        queued_turn_count: 1,
      });
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      assert.equal((yield* adapter.listSessions())[0]?.activeTurnId, turn.turnId);
      // No new assistant block is required to clear segment-local evidence;
      // result-time draining alone retires the failed segment's marker.
      harness.query.emit({
        ...makeSuccessfulClaudeResult(nativeSessionId),
        is_error: true,
        result: "Later unrelated error",
        user_message_uuid: followUpPromptUuid,
        queued_turn_count: 0,
      });
      const events = Array.from(yield* Fiber.join(collected));
      assert.equal(events.filter((event) => event.type === "turn.completed").length, 1);
      const completed = events.find((event) => event.type === "turn.completed");
      assert.equal(completed?.turnId, turn.turnId);
      assert.equal(completed?.payload.errorMessage, "Later unrelated error");
      assert.equal(
        events.some(
          (event) =>
            event.type === "runtime.warning" &&
            JSON.stringify(event.payload.detail).includes(CLAUDE_RESPONSE_LIMIT_MESSAGE),
        ),
        true,
      );
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect(
    "preserves Claude auth, interrupt and stop authority after response-limit telemetry",
    () => {
      const harness = makeHarness({ newQueryPerSession: true });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        let completedDeferred: Deferred.Deferred<void> | undefined;
        let exitedDeferred: Deferred.Deferred<void> | undefined;
        const turnEvents: ProviderRuntimeEvent[] = [];
        const recorder = yield* adapter.streamEvents.pipe(
          Stream.runForEach((event) => {
            turnEvents.push(event);
            if (event.type === "turn.completed" && completedDeferred)
              return Deferred.succeed(completedDeferred, undefined);
            if (event.type === "session.exited" && exitedDeferred)
              return Deferred.succeed(exitedDeferred, undefined);
            return Effect.void;
          }),
          Effect.forkChild,
        );
        for (const terminal of ["interrupt", "stop", "auth-assistant", "auth"] as const) {
          completedDeferred = yield* Deferred.make<void>();
          exitedDeferred = yield* Deferred.make<void>();
          turnEvents.length = 0;
          yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "approval-required" });
          const query = harness.queries.at(-1)!;
          yield* adapter.sendTurn({ threadId: THREAD_ID, input: "Analyze", attachments: [] });
          const nativeSessionId = "sdk-response-limit-control";
          query.emit(
            makeClaudeResponseLimitAssistant({ sessionId: nativeSessionId, text: "Received text" }),
          );
          query.emit(
            makeClaudeResponseLimitAssistant({
              sessionId: nativeSessionId,
              text: "Native limit diagnostic",
              error: "max_output_tokens",
              uuid: "71000000-0000-4000-8000-000000000040",
            }),
          );
          if (terminal === "stop") {
            yield* Effect.yieldNow;
            yield* Effect.yieldNow;
            yield* adapter.stopSession(THREAD_ID);
          } else {
            if (terminal === "auth-assistant") {
              query.emit(
                makeClaudeResponseLimitAssistant({
                  sessionId: nativeSessionId,
                  text: "Invalid authentication credentials",
                  error: "authentication_failed",
                  uuid: "71000000-0000-4000-8000-000000000044",
                }),
              );
            }
            query.emit({
              ...makeSuccessfulClaudeResult(nativeSessionId),
              is_error: true,
              result:
                terminal === "auth"
                  ? "Invalid authentication credentials"
                  : terminal === "auth-assistant"
                    ? "Unspecified execution failure"
                    : "Interrupted by user",
              ...(terminal === "auth" ? { api_error_status: 401 } : {}),
            });
          }
          yield* Deferred.await(completedDeferred);
          const events = [...turnEvents];
          const completed = events.find((event) => event.type === "turn.completed");
          assert.equal(
            completed?.payload.state,
            terminal === "auth" || terminal === "auth-assistant" ? "failed" : "interrupted",
          );
          assert.notEqual(completed?.payload.errorMessage, CLAUDE_RESPONSE_LIMIT_MESSAGE);
          assert.equal(events.filter((event) => event.type === "turn.completed").length, 1);
          if (terminal !== "stop" && terminal !== "auth") {
            yield* adapter.stopSession(THREAD_ID);
          }
          yield* Deferred.await(exitedDeferred);
        }
        yield* Fiber.interrupt(recorder);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "settles a truncated Claude stream from the authoritative result without message_stop",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const collected = yield* adapter.streamEvents.pipe(
          Stream.takeUntil((event) => event.type === "turn.completed"),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "approval-required" });
        yield* adapter.sendTurn({ threadId: THREAD_ID, input: "hello", attachments: [] });
        const assistant: SDKAssistantMessage = {
          type: "assistant",
          session_id: "sdk-truncated",
          uuid: "71000000-0000-4000-8000-000000000020",
          parent_tool_use_id: null,
          message: {
            id: "api-truncated",
            type: "message",
            role: "assistant",
            model: "claude-opus-4-6",
            container: null,
            context_management: null,
            diagnostics: null,
            stop_details: null,
            stop_reason: null,
            stop_sequence: null,
            usage: makeSuccessfulClaudeResult("sdk-truncated").usage,
            content: [{ type: "text", text: "Hello world", citations: null }],
          },
          aborted: true,
        };
        const partialEvents: Array<Extract<SDKMessage, { type: "stream_event" }>["event"]> = [
          { type: "message_start", message: { ...assistant.message, content: [] } },
          {
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "", citations: null },
          },
          { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello" } },
        ];
        for (const event of partialEvents)
          harness.query.emit({
            type: "stream_event",
            session_id: "sdk-truncated",
            uuid: "71000000-0000-4000-8000-000000000021",
            parent_tool_use_id: null,
            event,
          });
        harness.query.emit(assistant);
        harness.query.emit(makeSuccessfulClaudeResult("sdk-truncated"));
        const events = Array.from(yield* Fiber.join(collected));
        assert.equal(
          events
            .filter((event) => event.type === "content.delta")
            .map((event) => event.payload.delta)
            .join(""),
          "Hello world",
        );
        assert.equal(
          events.filter(
            (event) =>
              event.type === "item.completed" && event.payload.itemType === "assistant_message",
          ).length,
          1,
        );
        const completed = events.find((event) => event.type === "turn.completed");
        assert.equal(completed?.payload.state, "completed");
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect("writes provider-native observability records when enabled", () => {
    const nativeEvents: Array<{
      event?: {
        provider?: string;
        method?: string;
        threadId?: string;
        turnId?: string;
      };
    }> = [];
    const nativeThreadIds: Array<string | null> = [];
    const harness = makeHarness({
      nativeEventLogger: {
        filePath: "memory://claude-native-events",
        write: (event, threadId) => {
          nativeEvents.push(event as (typeof nativeEvents)[number]);
          nativeThreadIds.push(threadId ?? null);
          return Effect.void;
        },
        close: () => Effect.void,
      },
    });
    return Effect.gen(function* () {
      const adapter = yield* ClaudeAdapter;

      const session = yield* adapter.startSession({
        threadId: THREAD_ID,
        provider: ProviderDriverKind.make("claudeAgent"),
        runtimeMode: "full-access",
      });
      const turn = yield* adapter.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      const turnCompletedFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) => event.type === "turn.completed",
      ).pipe(Stream.runHead, Effect.forkChild);

      harness.query.emit({
        type: "stream_event",
        session_id: "sdk-session-native-log",
        uuid: "stream-native-log",
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          index: 0,
          delta: {
            type: "text_delta",
            text: "hi",
          },
        },
      } as unknown as SDKMessage);

      harness.query.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        errors: [],
        session_id: "sdk-session-native-log",
        uuid: "result-native-log",
      } as unknown as SDKMessage);

      const turnCompleted = yield* Fiber.join(turnCompletedFiber);
      assert.equal(turnCompleted._tag, "Some");

      assert.equal(nativeEvents.length > 0, true);
      assert.equal(
        nativeEvents.some((record) => record.event?.provider === "claudeAgent"),
        true,
      );
      assert.equal(
        nativeEvents.some((record) =>
          /^sha256:[a-f0-9]{64}$/.test(
            String(
              (record.event as { readonly providerThreadId?: string } | undefined)
                ?.providerThreadId,
            ),
          ),
        ),
        true,
      );
      assert.notInclude(encodeProviderJsonString(nativeEvents), "sdk-session-native-log");
      assert.notInclude(encodeProviderJsonString(nativeEvents), "stream-native-log");
      assert.notInclude(encodeProviderJsonString(nativeEvents), "result-native-log");
      assert.equal(
        nativeEvents.some((record) => String(record.event?.turnId) === String(turn.turnId)),
        true,
      );
      assert.equal(
        nativeEvents.some(
          (record) => record.event?.method === "claude/stream_event/content_block_delta/text_delta",
        ),
        true,
      );
      assert.equal(
        nativeThreadIds.every((threadId) => threadId === String(THREAD_ID)),
        true,
      );
    }).pipe(
      Effect.provideService(Random.Random, makeDeterministicRandomService()),
      Effect.provide(harness.layer),
    );
  });

  it.effect(
    "logs bounded native records without crashing when a >2 MiB SDKMessage arrives with active secrets",
    () => {
      const nativeEvents: Array<{
        readonly event?: {
          readonly method?: string;
          readonly payload?: unknown;
        };
      }> = [];
      const harness = makeHarness({
        nativeVersion: "2.1.321",
        nativeEventLogger: {
          filePath: "memory://claude-large-secret-message",
          write: (record) => {
            nativeEvents.push(record as (typeof nativeEvents)[number]);
            return Effect.void;
          },
          close: () => Effect.void,
        },
      });
      return Effect.gen(function* () {
        const serverConfig = yield* ServerConfig;
        const secretValue = "claude-large-payload-secret-sentinel";
        const { secret } = yield* Effect.promise(() =>
          getThreadSecretsStore(serverConfig.secretsDir).set({
            threadId: THREAD_ID,
            label: "api-key",
            value: secretValue,
          }),
        );

        const adapter = yield* ClaudeAdapter;
        const session = yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
        });
        yield* adapter.sendTurn({
          threadId: session.threadId,
          input: "send oversized image",
          attachments: [],
        });

        const preToolUse =
          harness.getLastCreateQueryInput()?.options.hooks?.PreToolUse?.[0]?.hooks?.[0];
        assert.ok(preToolUse);
        yield* Effect.promise(() =>
          preToolUse!(
            {
              hook_event_name: "PreToolUse",
              session_id: "sdk-session-large-secret",
              cwd: "/tmp/claude-adapter-test",
              transcript_path: "/tmp/claude-adapter-test/transcript.jsonl",
              tool_name: "Bash",
              tool_input: { command: `echo ${secret.reference}` },
            } as unknown as Parameters<typeof preToolUse>[0],
            "tool-use-secret-prime",
            { signal: new AbortController().signal },
          ),
        );

        const turnCompletedFiber = yield* Stream.filter(
          adapter.streamEvents,
          (event) => event.type === "turn.completed",
        ).pipe(Stream.runHead, Effect.forkChild);

        const largeImageChunk = "A".repeat(800_000);
        harness.query.emit({
          type: "user",
          session_id: "sdk-session-large-secret",
          uuid: "user-large-image-uuid",
          parent_tool_use_id: null,
          message: {
            role: "user",
            content: [
              {
                type: "image",
                source: {
                  type: "base64",
                  media_type: "image/png",
                  data: largeImageChunk,
                },
              },
              {
                type: "image",
                source: {
                  type: "base64",
                  media_type: "image/png",
                  data: largeImageChunk,
                },
              },
              {
                type: "image",
                source: {
                  type: "base64",
                  media_type: "image/png",
                  data: largeImageChunk,
                },
              },
              {
                type: "tool_result",
                tool_use_id: "tool-1",
                content: [
                  {
                    type: "resource_link",
                    uri: "file:///tmp/secret.txt",
                    name: `Result with ${secretValue}`,
                  },
                ],
              },
            ],
          },
        } as unknown as SDKMessage);

        // Also cover a non-user message whose bounded payload itself still exceeds
        // mapSecretStrings' 2 MiB total text ceiling: fallback omits payload instead of crashing
        // or leaking unredacted secret data.
        const largeTextBlock = "B".repeat(800_000);
        harness.query.emit({
          type: "assistant",
          session_id: "sdk-session-large-secret",
          uuid: "assistant-large-uuid",
          parent_tool_use_id: null,
          message: {
            role: "assistant",
            content: [
              { type: "text", text: `leak ${secretValue}` },
              { type: "text", text: largeTextBlock },
              { type: "text", text: largeTextBlock },
              { type: "text", text: largeTextBlock },
            ],
          },
        } as unknown as SDKMessage);

        harness.query.emit({
          type: "result",
          subtype: "success",
          is_error: false,
          errors: [],
          session_id: "sdk-session-large-secret",
          uuid: "result-large-secret",
        } as unknown as SDKMessage);

        const turnCompleted = yield* Fiber.join(turnCompletedFiber);
        assert.equal(turnCompleted._tag, "Some");
        if (turnCompleted._tag === "Some") {
          assert.equal(turnCompleted.value.payload.state, "completed");
        }

        const userLogged = nativeEvents.find((entry) => entry.event?.method === "claude/user");
        assert.ok(userLogged);
        assert.deepInclude(userLogged?.event?.payload as Record<string, unknown>, {
          type: "user",
          tool_result_count: 1,
        });

        const assistantLogged = nativeEvents.find(
          (entry) => entry.event?.method === "claude/assistant",
        );
        assert.deepEqual(assistantLogged?.event?.payload, {
          type: "assistant",
          payloadOmitted: "secret-redaction-bound",
        });

        assert.notInclude(encodeProviderJsonString(nativeEvents), secretValue);
        assert.notInclude(encodeProviderJsonString(nativeEvents), largeImageChunk);
      }).pipe(
        Effect.provideService(Random.Random, makeDeterministicRandomService()),
        Effect.provide(harness.layer),
      );
    },
  );

  it.effect(
    "fails the turn, publishes session.exited, cleans up, and allows next startSession when secret PostToolUse retires on oversized text",
    () =>
      Effect.gen(function* () {
        const harness = makeHarness({
          nativeVersion: "2.1.321",
          newQueryPerSession: true,
        });
        yield* Effect.gen(function* () {
          const serverConfig = yield* ServerConfig;
          const fs = yield* FileSystem.FileSystem;
          const secretValue = "claude-oversized-retire-secret-sentinel";
          const { secret } = yield* Effect.promise(() =>
            getThreadSecretsStore(serverConfig.secretsDir).set({
              threadId: THREAD_ID,
              label: "token",
              value: secretValue,
            }),
          );

          const adapter = yield* ClaudeAdapter;
          const session = yield* adapter.startSession({
            threadId: THREAD_ID,
            provider: ProviderDriverKind.make("claudeAgent"),
            runtimeMode: "full-access",
          });
          yield* adapter.sendTurn({
            threadId: session.threadId,
            input: "run tool with huge output",
            attachments: [],
          });

          const createInput = harness.getLastCreateQueryInput();
          const preToolUse = createInput?.options.hooks?.PreToolUse?.[0]?.hooks?.[0];
          const postToolUse = createInput?.options.hooks?.PostToolUse?.[0]?.hooks?.[0];
          const canUseTool = createInput?.options.canUseTool;
          assert.ok(preToolUse);
          assert.ok(postToolUse);
          assert.ok(canUseTool);

          // Extract runner connection path from system prompt append so we can verify cleanup.
          const appendText =
            typeof createInput?.options.systemPrompt === "object" &&
            createInput.options.systemPrompt !== null &&
            "append" in createInput.options.systemPrompt
              ? String(createInput.options.systemPrompt.append ?? "")
              : "";
          const connMatch = /--cafe-secret-exec '([^']+)'/.exec(appendText);
          assert.ok(connMatch?.[1]);
          const runnerConnectionPath = connMatch![1]!;
          assert.equal(yield* fs.exists(runnerConnectionPath), true);

          // Prime secret hook values via PreToolUse.
          yield* Effect.promise(() =>
            preToolUse!(
              {
                hook_event_name: "PreToolUse",
                session_id: "sdk-session-oversized",
                cwd: "/tmp/claude-adapter-test",
                transcript_path: "/tmp/claude-adapter-test/transcript.jsonl",
                tool_name: "Bash",
                tool_input: { command: `echo ${secret.reference}` },
              } as unknown as Parameters<typeof preToolUse>[0],
              "tool-use-prime",
              { signal: new AbortController().signal },
            ),
          );

          // Start both a pending approval and a pending AskUserQuestion to verify retirement settles both.
          const approvalPromise = canUseTool!("Bash", { command: "echo waiting" }, {
            signal: new AbortController().signal,
            toolUseID: "tool-pending-approval",
          } as Parameters<typeof canUseTool>[2]);
          const userInputPromise = canUseTool!(
            "AskUserQuestion",
            {
              questions: [
                {
                  question: "Continue?",
                  header: "Confirm",
                  options: [{ label: "Yes", description: "Proceed" }],
                  multiSelect: false,
                },
              ],
            },
            {
              signal: new AbortController().signal,
              toolUseID: "tool-pending-question",
            } as Parameters<typeof canUseTool>[2],
          );

          const eventsFiber = yield* Stream.takeUntil(
            adapter.streamEvents,
            (event) => event.type === "session.exited",
          ).pipe(Stream.runCollect, Effect.forkChild);

          // Invoke PostToolUse with oversized text (> 2 MiB across fields).
          const oversizedFailure = yield* Effect.promise(async () => {
            try {
              await postToolUse!(
                {
                  hook_event_name: "PostToolUse",
                  session_id: "sdk-session-oversized",
                  cwd: "/tmp/claude-adapter-test",
                  transcript_path: "/tmp/claude-adapter-test/transcript.jsonl",
                  tool_name: "Bash",
                  tool_input: { command: "cat huge.log" },
                  tool_response: {
                    stdout: "X".repeat(1_200_000),
                    stderr: "Y".repeat(1_200_000),
                    interrupted: false,
                    isImage: false,
                  },
                } as unknown as Parameters<typeof postToolUse>[0],
                "tool-use-oversized",
                { signal: new AbortController().signal },
              );
              return undefined;
            } catch (error) {
              return error;
            }
          });
          assert.instanceOf(oversizedFailure, Error);

          const approvalDecision = yield* Effect.promise(() => approvalPromise).pipe(
            Effect.timeoutOption(2_000),
          );
          assert.equal(approvalDecision._tag, "Some");
          if (approvalDecision._tag === "Some") {
            assert.ok(approvalDecision.value);
            assert.equal(approvalDecision.value.behavior, "deny");
          }
          const userInputDecision = yield* Effect.promise(() => userInputPromise).pipe(
            Effect.timeoutOption(2_000),
          );
          assert.equal(userInputDecision._tag, "Some");
          if (userInputDecision._tag === "Some") {
            assert.ok(userInputDecision.value);
            assert.equal(userInputDecision.value.behavior, "deny");
          }

          const collected = yield* Fiber.join(eventsFiber).pipe(Effect.timeoutOption(2_000));
          assert.equal(collected._tag, "Some");
          const events = collected._tag === "Some" ? Array.from(collected.value) : [];
          const turnCompleted = events.find((event) => event.type === "turn.completed");
          assert.ok(turnCompleted);
          if (turnCompleted?.type === "turn.completed") {
            assert.equal(turnCompleted.payload.state, "failed");
            assert.isString(turnCompleted.payload.errorMessage);
            assert.notInclude(turnCompleted.payload.errorMessage ?? "", secretValue);
            assert.notInclude(turnCompleted.payload.errorMessage ?? "", "XXXX");
          }
          const sessionExited = events.find((event) => event.type === "session.exited");
          assert.ok(sessionExited);
          assert.equal(yield* fs.exists(runnerConnectionPath), false);

          // Next startSession succeeds normally once native close is confirmed.
          const nextSession = yield* adapter.startSession({
            threadId: THREAD_ID,
            provider: ProviderDriverKind.make("claudeAgent"),
            runtimeMode: "full-access",
          });
          assert.equal(nextSession.status, "ready");
        }).pipe(
          Effect.provideService(Random.Random, makeDeterministicRandomService()),
          Effect.provide(harness.layer),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "keeps the uncertain-ownership fence when secret PostToolUse retirement cannot confirm native close",
    () =>
      Effect.gen(function* () {
        const harness = makeHarness({
          nativeVersion: "2.1.321",
        });
        harness.query.closeFailure = new Error("synthetic close failure");
        yield* Effect.gen(function* () {
          const serverConfig = yield* ServerConfig;
          const fs = yield* FileSystem.FileSystem;
          const secretValue = "claude-uncertain-close-secret-sentinel";
          const { secret } = yield* Effect.promise(() =>
            getThreadSecretsStore(serverConfig.secretsDir).set({
              threadId: THREAD_ID,
              label: "token",
              value: secretValue,
            }),
          );

          const adapter = yield* ClaudeAdapter;
          const session = yield* adapter.startSession({
            threadId: THREAD_ID,
            provider: ProviderDriverKind.make("claudeAgent"),
            runtimeMode: "full-access",
          });
          yield* adapter.sendTurn({
            threadId: session.threadId,
            input: "run tool with huge output and failing close",
            attachments: [],
          });

          const createInput = harness.getLastCreateQueryInput();
          const preToolUse = createInput?.options.hooks?.PreToolUse?.[0]?.hooks?.[0];
          const postToolUse = createInput?.options.hooks?.PostToolUse?.[0]?.hooks?.[0];
          assert.ok(preToolUse);
          assert.ok(postToolUse);

          const appendText =
            typeof createInput?.options.systemPrompt === "object" &&
            createInput.options.systemPrompt !== null &&
            "append" in createInput.options.systemPrompt
              ? String(createInput.options.systemPrompt.append ?? "")
              : "";
          const connMatch = /--cafe-secret-exec '([^']+)'/.exec(appendText);
          assert.ok(connMatch?.[1]);
          const runnerConnectionPath = connMatch![1]!;

          yield* Effect.promise(() =>
            preToolUse!(
              {
                hook_event_name: "PreToolUse",
                session_id: "sdk-session-uncertain",
                cwd: "/tmp/claude-adapter-test",
                transcript_path: "/tmp/claude-adapter-test/transcript.jsonl",
                tool_name: "Bash",
                tool_input: { command: `echo ${secret.reference}` },
              } as unknown as Parameters<typeof preToolUse>[0],
              "tool-use-prime",
              { signal: new AbortController().signal },
            ),
          );

          const turnFailedFiber = yield* Stream.filter(
            adapter.streamEvents,
            (event) => event.type === "turn.completed",
          ).pipe(Stream.runHead, Effect.forkChild);

          const hookError = yield* Effect.promise(async () => {
            try {
              await postToolUse!(
                {
                  hook_event_name: "PostToolUse",
                  session_id: "sdk-session-uncertain",
                  cwd: "/tmp/claude-adapter-test",
                  transcript_path: "/tmp/claude-adapter-test/transcript.jsonl",
                  tool_name: "Bash",
                  tool_input: { command: "cat huge.log" },
                  tool_response: {
                    stdout: "Z".repeat(2_200_000),
                    stderr: "",
                    interrupted: false,
                    isImage: false,
                  },
                } as unknown as Parameters<typeof postToolUse>[0],
                "tool-use-oversized",
                { signal: new AbortController().signal },
              );
              return undefined;
            } catch (error) {
              return error;
            }
          });
          assert.instanceOf(hookError, Error);

          const turnCompleted = yield* Fiber.join(turnFailedFiber).pipe(
            Effect.timeoutOption(2_000),
          );
          assert.equal(turnCompleted._tag, "Some");
          if (turnCompleted._tag === "Some" && turnCompleted.value._tag === "Some") {
            assert.equal(turnCompleted.value.value.payload.state, "failed");
          }
          assert.equal(yield* fs.exists(runnerConnectionPath), false);

          // Native close failed: uncertain-ownership fence must still block replacement.
          const restartResult = yield* adapter
            .startSession({
              threadId: THREAD_ID,
              provider: ProviderDriverKind.make("claudeAgent"),
              runtimeMode: "full-access",
            })
            .pipe(Effect.result);
          assert.equal(restartResult._tag, "Failure");
        }).pipe(
          Effect.provideService(Random.Random, makeDeterministicRandomService()),
          Effect.provide(harness.layer),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "attaches global stdio and proxied HTTP MCP servers via initialize delivery without alwaysLoad and revokes proxy grants on stop",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const directory = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "claude-global-mcp-init-",
        });
        const harness = makeHarness({
          cwd: directory,
          baseDir: directory,
          nativeVersion: "2.1.346",
          claudeConfig: { homePath: directory },
        });
        yield* Effect.gen(function* () {
          const config = yield* ServerConfig;
          const store = new GlobalMcpStore({
            stateDir: config.stateDir,
            secretsDir: config.secretsDir,
          });
          yield* Effect.promise(() =>
            store.save({
              name: GlobalMcpServerName.make("local_cli"),
              enabled: true,
              transport: "stdio",
              command: "node",
              args: ["tool.js"],
              env: [{ name: "API_SECRET", value: "sec-value", sensitive: true }],
            }),
          );
          yield* Effect.promise(() =>
            store.save({
              name: GlobalMcpServerName.make("linear"),
              enabled: true,
              transport: "http",
              url: "https://mcp.linear.app/mcp",
              authMode: "oauth",
              headers: [],
            }),
          );
          const proxy = yield* Effect.promise(() => startRemoteMcpProxy({ store }));
          const uninstall = installGlobalMcpProxyRuntime({ store, proxy });
          yield* Effect.addFinalizer(() =>
            Effect.gen(function* () {
              uninstall();
              yield* Effect.promise(() => proxy.close());
            }),
          );

          const adapter = yield* ClaudeAdapter;
          yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "full-access" });
          const createInput = harness.getLastCreateQueryInput();
          assert.equal(createInput?.options.mcpServersDelivery, "initialize");
          const mcpServers = createInput?.options.mcpServers ?? {};
          assert.deepEqual(mcpServers.local_cli, {
            type: "stdio",
            command: "node",
            args: ["tool.js"],
            env: { API_SECRET: "sec-value" },
          });
          const linearConfig = mcpServers.linear as
            | {
                type?: string;
                url?: string;
                headers?: Record<string, string>;
                alwaysLoad?: boolean;
              }
            | undefined;
          assert.equal(linearConfig?.type, "http");
          assert.equal(linearConfig?.alwaysLoad, undefined);
          assert.include(linearConfig?.url ?? "", `http://127.0.0.1:${proxy.port}/mcp/remote/`);
          const authHeader = linearConfig?.headers?.Authorization ?? "";
          assert.isTrue(authHeader.startsWith("Bearer cafe-global-mcp:"));

          yield* adapter.stopSession(THREAD_ID);
          const afterStop = yield* Effect.promise(() =>
            fetch(linearConfig!.url!, {
              method: "POST",
              headers: { Authorization: authHeader },
              body: "{}",
            }),
          );
          assert.equal(afterStop.status, 401);
        }).pipe(
          Effect.provideService(Random.Random, makeDeterministicRandomService()),
          Effect.provide(harness.layer),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "skips secret-bearing global MCP servers on older Claude CLI argv delivery while keeping secret-free stdio",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const directory = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "claude-global-mcp-argv-",
        });
        const harness = makeHarness({
          cwd: directory,
          baseDir: directory,
          nativeVersion: "2.1.200",
          claudeConfig: { homePath: directory },
        });
        yield* Effect.gen(function* () {
          const config = yield* ServerConfig;
          const store = new GlobalMcpStore({
            stateDir: config.stateDir,
            secretsDir: config.secretsDir,
          });
          yield* Effect.promise(() =>
            store.save({
              name: GlobalMcpServerName.make("public_cli"),
              enabled: true,
              transport: "stdio",
              command: "node",
              args: ["public.js"],
              env: [{ name: "LOG_LEVEL", value: "info", sensitive: false }],
            }),
          );
          yield* Effect.promise(() =>
            store.save({
              name: GlobalMcpServerName.make("secret_cli"),
              enabled: true,
              transport: "stdio",
              command: "node",
              args: ["secret.js"],
              env: [{ name: "API_TOKEN", value: "do-not-put-on-argv", sensitive: true }],
            }),
          );
          yield* Effect.promise(() =>
            store.save({
              name: GlobalMcpServerName.make("linear"),
              enabled: true,
              transport: "http",
              url: "https://mcp.linear.app/mcp",
              authMode: "oauth",
              headers: [],
            }),
          );
          const proxy = yield* Effect.promise(() => startRemoteMcpProxy({ store }));
          const uninstall = installGlobalMcpProxyRuntime({ store, proxy });
          yield* Effect.addFinalizer(() =>
            Effect.gen(function* () {
              uninstall();
              yield* Effect.promise(() => proxy.close());
            }),
          );

          const adapter = yield* ClaudeAdapter;
          yield* adapter.startSession({ threadId: THREAD_ID, runtimeMode: "full-access" });
          const createInput = harness.getLastCreateQueryInput();
          assert.equal(createInput?.options.mcpServersDelivery, "argv");
          const mcpServers = createInput?.options.mcpServers ?? {};
          assert.isDefined(mcpServers.public_cli);
          assert.isUndefined(mcpServers.secret_cli);
          assert.isUndefined(mcpServers.linear);
        }).pipe(
          Effect.provideService(Random.Random, makeDeterministicRandomService()),
          Effect.provide(harness.layer),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
