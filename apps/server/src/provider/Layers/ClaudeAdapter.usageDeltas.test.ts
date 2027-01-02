import type {
  Options as ClaudeQueryOptions,
  Query as ClaudeSdkQuery,
  PermissionMode,
  SDKControlInterruptResponse,
  SDKMessage,
  SDKResultSuccess,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  ClaudeSettings,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ProviderRuntimeEvent,
} from "@cafecode/contracts";
import { createModelSelection } from "@cafecode/shared/model";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { ServerConfig } from "../../config.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import type { ClaudeAdapterShape } from "../Services/ClaudeAdapter.ts";
import { makeClaudeAdapter, type ClaudeAdapterLiveOptions } from "./ClaudeAdapter.ts";

const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);
const THREAD_ID = ThreadId.make("thread-claude-usage-deltas");

class ClaudeAdapter extends Context.Service<ClaudeAdapter, ClaudeAdapterShape>()(
  "test/ClaudeAdapterUsageDeltas",
) {}

class FakeClaudeQuery implements AsyncIterable<SDKMessage> {
  private readonly queue: Array<SDKMessage> = [];
  private readonly waiters: Array<{
    readonly resolve: (value: IteratorResult<SDKMessage>) => void;
    readonly reject: (reason: unknown) => void;
  }> = [];
  private done = false;

  readonly waitForExit = async (): Promise<void> => {
    if (!this.done) throw new Error("Synthetic query has not exited.");
  };

  emit(message: SDKMessage): void {
    if (this.done) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter.resolve({ done: false, value: message });
      return;
    }
    this.queue.push(message);
  }

  finish(): void {
    if (this.done) return;
    this.done = true;
    for (const waiter of this.waiters.splice(0)) {
      waiter.resolve({ done: true, value: undefined });
    }
  }

  readonly interrupt = async (): Promise<SDKControlInterruptResponse | undefined> => undefined;
  readonly setModel = async (_model?: string): Promise<void> => {};
  readonly applyFlagSettings: ClaudeSdkQuery["applyFlagSettings"] = async () => {};
  readonly setPermissionMode = async (mode: PermissionMode): Promise<unknown> => ({ mode });
  readonly setMaxThinkingTokens = async (): Promise<void> => {};
  readonly close = (): void => {
    this.finish();
  };

  [Symbol.asyncIterator](): AsyncIterator<SDKMessage> {
    return {
      next: () => {
        if (this.queue.length > 0) {
          const value = this.queue.shift();
          if (value) {
            return Promise.resolve({ done: false, value });
          }
        }
        if (this.done) {
          return Promise.resolve({ done: true, value: undefined });
        }
        return new Promise((resolve, reject) => {
          this.waiters.push({ resolve, reject });
        });
      },
    };
  }
}

function makeHarness(config?: { readonly newQueryPerSession?: boolean }) {
  const query = new FakeClaudeQuery();
  const queries = [query];
  let createCount = 0;

  const adapterOptions: ClaudeAdapterLiveOptions = {
    createQuery: (_input: {
      readonly prompt: AsyncIterable<SDKUserMessage>;
      readonly options: ClaudeQueryOptions;
    }) => {
      createCount += 1;
      if (config?.newQueryPerSession && createCount > 1) {
        const next = new FakeClaudeQuery();
        queries.push(next);
        return next;
      }
      return query;
    },
  };

  return {
    layer: Layer.effect(
      ClaudeAdapter,
      makeClaudeAdapter(decodeClaudeSettings({}), adapterOptions),
    ).pipe(
      Layer.provideMerge(
        ServerConfig.layerTest("/tmp/claude-usage-deltas-test", {
          prefix: "claude-usage-deltas-test-",
        }),
      ),
      Layer.provideMerge(ServerSettingsService.layerTest()),
      Layer.provideMerge(NodeServices.layer),
    ),
    query,
    queries,
  };
}

function makeSuccessfulResult(
  sessionId: string,
  overrides?: Partial<SDKResultSuccess>,
): SDKResultSuccess {
  return {
    type: "result",
    subtype: "success",
    is_error: false,
    duration_ms: 1,
    duration_api_ms: 1,
    num_turns: 1,
    result: "done",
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
    ...overrides,
  };
}

function usageSnapshotsFrom(events: ReadonlyArray<ProviderRuntimeEvent>) {
  return events.flatMap((event) =>
    event.type === "thread.token-usage.updated" ? [event.payload.usage] : [],
  );
}

describe("ClaudeAdapter usage deltas (S01-002)", () => {
  it.effect(
    "preserves active message input and cache counts across partial output-only deltas without collapsing or double counting",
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

        const sessionId = "sdk-session-partial-delta-realistic";
        // Realistic Anthropic stream: message_start -> content block -> mid-stream
        // assistant frame -> output-only message_delta(s) -> message_stop ->
        // final full assistant snapshot -> turn result.
        harness.query.emit({
          type: "stream_event",
          session_id: sessionId,
          parent_tool_use_id: null,
          uuid: "evt-start-1",
          event: {
            type: "message_start",
            message: {
              id: "msg-realistic-1",
              model: "claude-sonnet-5",
              role: "assistant",
              content: [],
              stop_reason: null,
              usage: {
                input_tokens: 1_000,
                cache_creation_input_tokens: 1_000,
                cache_read_input_tokens: 3_000,
                output_tokens: 0,
              },
            },
          },
        } as unknown as SDKMessage);

        harness.query.emit({
          type: "stream_event",
          session_id: sessionId,
          parent_tool_use_id: null,
          uuid: "evt-block-start",
          event: {
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "" },
          },
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "stream_event",
          session_id: sessionId,
          parent_tool_use_id: null,
          uuid: "evt-block-delta",
          event: {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "Hello" },
          },
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "stream_event",
          session_id: sessionId,
          parent_tool_use_id: null,
          uuid: "evt-block-stop",
          event: { type: "content_block_stop", index: 0 },
        } as unknown as SDKMessage);

        // Claude Code emits per-block assistant frames before message_delta with
        // stop_reason: null and placeholder output_tokens. This must NOT wipe out
        // the active message's input baseline before message_delta arrives.
        harness.query.emit({
          type: "assistant",
          session_id: sessionId,
          parent_tool_use_id: null,
          uuid: "evt-assistant-mid",
          message: {
            id: "msg-realistic-1",
            model: "claude-sonnet-5",
            role: "assistant",
            content: [{ type: "text", text: "Hello" }],
            stop_reason: null,
            usage: {
              input_tokens: 1_000,
              cache_creation_input_tokens: 1_000,
              cache_read_input_tokens: 3_000,
              output_tokens: 1,
            },
          },
        } as unknown as SDKMessage);

        // BetaMessageDeltaUsage with null input/cache/iterations fields.
        harness.query.emit({
          type: "stream_event",
          session_id: sessionId,
          parent_tool_use_id: null,
          uuid: "evt-delta-1",
          event: {
            type: "message_delta",
            delta: { stop_reason: null },
            usage: {
              input_tokens: null,
              cache_creation_input_tokens: null,
              cache_read_input_tokens: null,
              iterations: null,
              output_tokens: 7,
            },
          },
        } as unknown as SDKMessage);

        // Second cumulative output-only delta on the same message must replace
        // output_tokens (5000 + 23 = 5023), never double count (5007 + 23).
        harness.query.emit({
          type: "stream_event",
          session_id: sessionId,
          parent_tool_use_id: null,
          uuid: "evt-delta-2",
          event: {
            type: "message_delta",
            delta: { stop_reason: "end_turn" },
            usage: {
              output_tokens: 23,
            },
          },
        } as unknown as SDKMessage);

        harness.query.emit({
          type: "stream_event",
          session_id: sessionId,
          parent_tool_use_id: null,
          uuid: "evt-stop-1",
          event: { type: "message_stop" },
        } as unknown as SDKMessage);

        // Final full assistant snapshot matches the accumulated delta and is deduplicated.
        harness.query.emit({
          type: "assistant",
          session_id: sessionId,
          parent_tool_use_id: null,
          uuid: "evt-assistant-final",
          message: {
            id: "msg-realistic-1",
            model: "claude-sonnet-5",
            role: "assistant",
            content: [{ type: "text", text: "Hello" }],
            stop_reason: "end_turn",
            usage: {
              input_tokens: 1_000,
              cache_creation_input_tokens: 1_000,
              cache_read_input_tokens: 3_000,
              output_tokens: 23,
            },
          },
        } as unknown as SDKMessage);

        harness.query.emit(
          makeSuccessfulResult(sessionId, {
            usage: {
              cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
              cache_creation_input_tokens: 1_000,
              cache_read_input_tokens: 3_000,
              inference_geo: "global",
              input_tokens: 1_000,
              fallback_credit: null,
              iterations: [],
              output_tokens_details: { thinking_tokens: 0 },
              output_tokens: 23,
              server_tool_use: { web_fetch_requests: 0, web_search_requests: 0 },
              service_tier: "standard",
              speed: "standard",
            },
            modelUsage: {
              "claude-sonnet-5": {
                inputTokens: 1_000,
                outputTokens: 23,
                cacheReadInputTokens: 3_000,
                cacheCreationInputTokens: 1_000,
                webSearchRequests: 0,
                costUSD: 0,
                contextWindow: 200_000,
                maxOutputTokens: 64_000,
              },
            },
          }),
        );

        const usages = usageSnapshotsFrom(Array.from(yield* Fiber.join(observed)));
        assert.deepEqual(
          usages.map((usage) => ({
            usedTokens: usage.usedTokens,
            lastUsedTokens: usage.lastUsedTokens,
            inputTokens: usage.inputTokens,
            cachedInputTokens: usage.cachedInputTokens,
            cacheWriteInputTokens: usage.cacheWriteInputTokens,
            outputTokens: usage.outputTokens,
            maxTokens: usage.maxTokens,
          })),
          [
            {
              usedTokens: 5_000,
              lastUsedTokens: 5_000,
              inputTokens: 5_000,
              cachedInputTokens: 3_000,
              cacheWriteInputTokens: 1_000,
              outputTokens: 0,
              maxTokens: undefined,
            },
            {
              usedTokens: 5_001,
              lastUsedTokens: 5_001,
              inputTokens: 5_000,
              cachedInputTokens: 3_000,
              cacheWriteInputTokens: 1_000,
              outputTokens: 1,
              maxTokens: undefined,
            },
            {
              usedTokens: 5_007,
              lastUsedTokens: 5_007,
              inputTokens: 5_000,
              cachedInputTokens: 3_000,
              cacheWriteInputTokens: 1_000,
              outputTokens: 7,
              maxTokens: undefined,
            },
            {
              usedTokens: 5_023,
              lastUsedTokens: 5_023,
              inputTokens: 5_000,
              cachedInputTokens: 3_000,
              cacheWriteInputTokens: 1_000,
              outputTokens: 23,
              maxTokens: undefined,
            },
            {
              usedTokens: 5_023,
              lastUsedTokens: 5_023,
              inputTokens: 5_000,
              cachedInputTokens: 3_000,
              cacheWriteInputTokens: 1_000,
              outputTokens: 23,
              maxTokens: 200_000,
            },
          ],
        );
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "honors full snapshot replacement on message_delta without double counting or retaining stale cache counts",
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

        const sessionId = "sdk-session-full-replacement";
        let seq = 0;
        const emitStream = (event: unknown) =>
          harness.query.emit({
            type: "stream_event",
            session_id: sessionId,
            parent_tool_use_id: null,
            uuid: `evt-replace-${seq++}`,
            event,
          } as unknown as SDKMessage);

        emitStream({
          type: "message_start",
          message: {
            id: "msg-replace-1",
            usage: {
              input_tokens: 1_000,
              cache_creation_input_tokens: 1_000,
              cache_read_input_tokens: 3_000,
              output_tokens: 0,
            },
          },
        });
        // Partial output-only delta preserves 5000 input + cache split.
        emitStream({
          type: "message_delta",
          usage: { output_tokens: 7 },
        });
        // Full snapshot replacement with updated input & cache counts.
        emitStream({
          type: "message_delta",
          usage: {
            input_tokens: 1_500,
            cache_creation_input_tokens: 500,
            cache_read_input_tokens: 4_000,
            output_tokens: 15,
          },
        });
        // Later output-only delta inherits the replaced 6000 baseline, not 5000.
        emitStream({
          type: "message_delta",
          usage: { output_tokens: 30 },
        });
        // Full replacement with no cache counts replaces completely (no 5000 + 4500 double count).
        emitStream({
          type: "message_delta",
          usage: {
            input_tokens: 5_000,
            output_tokens: 35,
          },
        });
        // Explicit zero input counters replace rather than being treated as omitted.
        emitStream({
          type: "message_delta",
          usage: {
            input_tokens: 0,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
            output_tokens: 40,
          },
        });
        emitStream({ type: "message_stop" });
        harness.query.emit(makeSuccessfulResult(sessionId));

        const usages = usageSnapshotsFrom(Array.from(yield* Fiber.join(observed)));
        assert.deepEqual(
          usages.map((usage) => ({
            usedTokens: usage.usedTokens,
            inputTokens: usage.inputTokens,
            cachedInputTokens: usage.cachedInputTokens,
            cacheWriteInputTokens: usage.cacheWriteInputTokens,
            outputTokens: usage.outputTokens,
          })),
          [
            {
              usedTokens: 5_000,
              inputTokens: 5_000,
              cachedInputTokens: 3_000,
              cacheWriteInputTokens: 1_000,
              outputTokens: 0,
            },
            {
              usedTokens: 5_007,
              inputTokens: 5_000,
              cachedInputTokens: 3_000,
              cacheWriteInputTokens: 1_000,
              outputTokens: 7,
            },
            {
              usedTokens: 6_015,
              inputTokens: 6_000,
              cachedInputTokens: 4_000,
              cacheWriteInputTokens: 500,
              outputTokens: 15,
            },
            {
              usedTokens: 6_030,
              inputTokens: 6_000,
              cachedInputTokens: 4_000,
              cacheWriteInputTokens: 500,
              outputTokens: 30,
            },
            {
              usedTokens: 5_035,
              inputTokens: 5_000,
              cachedInputTokens: undefined,
              cacheWriteInputTokens: undefined,
              outputTokens: 35,
            },
            {
              usedTokens: 40,
              inputTokens: undefined,
              cachedInputTokens: undefined,
              cacheWriteInputTokens: undefined,
              outputTokens: 40,
            },
          ],
        );
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "isolates active input baselines across nested subagents, message_stop, message_start resets, compact_boundary, and iterations",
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
        yield* adapter.sendTurn({ threadId: THREAD_ID, input: "multi-step", attachments: [] });

        const sessionId = "sdk-session-isolation";
        let seq = 0;
        const emitStream = (event: unknown, parentToolUseId: string | null = null) =>
          harness.query.emit({
            type: "stream_event",
            session_id: sessionId,
            parent_tool_use_id: parentToolUseId,
            uuid: `evt-iso-${seq++}`,
            event,
          } as unknown as SDKMessage);

        // Step 1: primary message_start with interleaved nested subagent stream.
        emitStream({
          type: "message_start",
          message: {
            id: "msg-step-1",
            usage: {
              input_tokens: 1_000,
              cache_creation_input_tokens: 1_000,
              cache_read_input_tokens: 3_000,
              output_tokens: 0,
            },
          },
        });
        emitStream(
          {
            type: "message_start",
            message: { id: "msg-child", usage: { input_tokens: 999, output_tokens: 0 } },
          },
          "toolu_subagent_1",
        );
        emitStream({ type: "message_delta", usage: { output_tokens: 50 } }, "toolu_subagent_1");
        emitStream({ type: "message_stop" }, "toolu_subagent_1");
        emitStream({ type: "message_delta", usage: { output_tokens: 7 } });
        emitStream({ type: "message_stop" });

        // Orphan output-only delta after message_stop must NOT reuse Step 1's 5000 input.
        emitStream({ type: "message_delta", usage: { output_tokens: 9 } });

        // Step 2: new message_start replaces baseline; later usage-less message_start clears it.
        emitStream({
          type: "message_start",
          message: {
            id: "msg-step-2",
            usage: {
              input_tokens: 200,
              cache_creation_input_tokens: 800,
              cache_read_input_tokens: 5_500,
              output_tokens: 0,
            },
          },
        });
        emitStream({ type: "message_delta", usage: { output_tokens: 30 } });

        // Usage-less message_start (without prior message_stop) clears Step 2's baseline.
        emitStream({
          type: "message_start",
          message: { id: "msg-step-3" },
        });
        emitStream({ type: "message_delta", usage: { output_tokens: 11 } });

        // compact_boundary clears an unstopped active message's pre-compaction input.
        emitStream({
          type: "message_start",
          message: {
            id: "msg-step-4",
            usage: { input_tokens: 4_000, output_tokens: 0 },
          },
        });
        harness.query.emit({
          type: "system",
          subtype: "compact_boundary",
          session_id: sessionId,
          uuid: "evt-compact-boundary",
          compact_metadata: { trigger: "auto", pre_tokens: 4_000 },
        } as unknown as SDKMessage);
        emitStream({ type: "message_delta", usage: { output_tokens: 12 } });

        // Multi-iteration message_delta with null aggregate input must keep final iteration
        // occupancy (6350) instead of injecting message_start input that would violate count <= aggregate.
        emitStream({
          type: "message_start",
          message: {
            id: "msg-step-5",
            usage: {
              input_tokens: 1_000,
              cache_creation_input_tokens: 500,
              cache_read_input_tokens: 3_500,
              output_tokens: 0,
            },
          },
        });
        emitStream({
          type: "message_delta",
          usage: {
            input_tokens: null,
            cache_creation_input_tokens: null,
            cache_read_input_tokens: null,
            output_tokens: 200,
            iterations: [
              {
                type: "message",
                input_tokens: 1_000,
                cache_creation_input_tokens: 500,
                cache_read_input_tokens: 3_500,
                output_tokens: 50,
              },
              {
                type: "message",
                input_tokens: 1_200,
                cache_creation_input_tokens: 0,
                cache_read_input_tokens: 5_000,
                output_tokens: 150,
              },
            ],
          },
        });
        emitStream({ type: "message_stop" });

        harness.query.emit(makeSuccessfulResult(sessionId));

        const usages = usageSnapshotsFrom(Array.from(yield* Fiber.join(observed)));
        assert.deepEqual(
          usages.map((usage) => ({
            usedTokens: usage.usedTokens,
            inputTokens: usage.inputTokens,
            cachedInputTokens: usage.cachedInputTokens,
            cacheWriteInputTokens: usage.cacheWriteInputTokens,
            outputTokens: usage.outputTokens,
          })),
          [
            {
              usedTokens: 5_000,
              inputTokens: 5_000,
              cachedInputTokens: 3_000,
              cacheWriteInputTokens: 1_000,
              outputTokens: 0,
            },
            {
              usedTokens: 5_007,
              inputTokens: 5_000,
              cachedInputTokens: 3_000,
              cacheWriteInputTokens: 1_000,
              outputTokens: 7,
            },
            {
              usedTokens: 9,
              inputTokens: undefined,
              cachedInputTokens: undefined,
              cacheWriteInputTokens: undefined,
              outputTokens: 9,
            },
            {
              usedTokens: 6_500,
              inputTokens: 6_500,
              cachedInputTokens: 5_500,
              cacheWriteInputTokens: 800,
              outputTokens: 0,
            },
            {
              usedTokens: 6_530,
              inputTokens: 6_500,
              cachedInputTokens: 5_500,
              cacheWriteInputTokens: 800,
              outputTokens: 30,
            },
            {
              usedTokens: 11,
              inputTokens: undefined,
              cachedInputTokens: undefined,
              cacheWriteInputTokens: undefined,
              outputTokens: 11,
            },
            {
              usedTokens: 4_000,
              inputTokens: 4_000,
              cachedInputTokens: undefined,
              cacheWriteInputTokens: undefined,
              outputTokens: 0,
            },
            {
              usedTokens: 12,
              inputTokens: undefined,
              cachedInputTokens: undefined,
              cacheWriteInputTokens: undefined,
              outputTokens: 12,
            },
            {
              usedTokens: 5_000,
              inputTokens: 5_000,
              cachedInputTokens: 3_500,
              cacheWriteInputTokens: 500,
              outputTokens: 0,
            },
            {
              usedTokens: 6_350,
              inputTokens: undefined,
              cachedInputTokens: undefined,
              cacheWriteInputTokens: undefined,
              outputTokens: 200,
            },
          ],
        );
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "prevents stale input reuse across turn resets, message-id mismatch, conversation_reset, and query replacement",
    () => {
      const harness = makeHarness({ newQueryPerSession: true });
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const events: Array<ProviderRuntimeEvent> = [];
        const collector = yield* Stream.runForEach(adapter.streamEvents, (event) =>
          Effect.sync(() => {
            events.push(event);
          }),
        ).pipe(Effect.forkChild);

        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
        });

        // Turn 1 starts a message with 5000 input and completes without message_stop.
        yield* adapter.sendTurn({ threadId: THREAD_ID, input: "turn 1", attachments: [] });
        const sessionId = "sdk-session-reset-guards";
        harness.query.emit({
          type: "stream_event",
          session_id: sessionId,
          parent_tool_use_id: null,
          uuid: "evt-t1-start",
          event: {
            type: "message_start",
            message: {
              id: "msg-t1",
              usage: { input_tokens: 5_000, output_tokens: 0 },
            },
          },
        } as unknown as SDKMessage);
        harness.query.emit(
          makeSuccessfulResult(sessionId, {
            usage: {
              cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 0,
              inference_geo: "global",
              input_tokens: 5_000,
              fallback_credit: null,
              iterations: [],
              output_tokens_details: { thinking_tokens: 0 },
              output_tokens: 0,
              server_tool_use: { web_fetch_requests: 0, web_search_requests: 0 },
              service_tier: "standard",
              speed: "standard",
            },
          }),
        );
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        // Turn 2: orphan output-only delta must NOT reuse Turn 1's 5000 input.
        yield* adapter.sendTurn({ threadId: THREAD_ID, input: "turn 2", attachments: [] });
        harness.query.emit({
          type: "stream_event",
          session_id: sessionId,
          parent_tool_use_id: null,
          uuid: "evt-t2-orphan-delta",
          event: {
            type: "message_delta",
            usage: { output_tokens: 7 },
          },
        } as unknown as SDKMessage);

        // Turn 2 active message followed by a mismatched api_message_id delta.
        harness.query.emit({
          type: "stream_event",
          session_id: sessionId,
          parent_tool_use_id: null,
          uuid: "evt-t2-start",
          event: {
            type: "message_start",
            message: {
              id: "msg-t2",
              usage: { input_tokens: 3_000, output_tokens: 0 },
            },
          },
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "stream_event",
          session_id: sessionId,
          parent_tool_use_id: null,
          api_message_id: "msg-other",
          uuid: "evt-t2-mismatched-id",
          event: {
            type: "message_delta",
            usage: { output_tokens: 8 },
          },
        } as unknown as SDKMessage);

        // Active message interrupted by conversation_reset clears both active input and lastKnownTokenUsage.
        harness.query.emit({
          type: "stream_event",
          session_id: sessionId,
          parent_tool_use_id: null,
          uuid: "evt-pre-reset-start",
          event: {
            type: "message_start",
            message: {
              id: "msg-pre-reset",
              usage: { input_tokens: 4_000, output_tokens: 0 },
            },
          },
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "conversation_reset",
          session_id: sessionId,
          new_conversation_id: "30000000-0000-4000-8000-000000000001",
          uuid: "evt-conversation-reset",
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "stream_event",
          session_id: "30000000-0000-4000-8000-000000000001",
          parent_tool_use_id: null,
          uuid: "evt-post-reset-delta",
          event: {
            type: "message_delta",
            usage: { output_tokens: 6 },
          },
        } as unknown as SDKMessage);

        // Reset again and finish with a result-only turn to verify lastKnownTokenUsage did not leak across reset.
        harness.query.emit({
          type: "conversation_reset",
          session_id: "30000000-0000-4000-8000-000000000001",
          new_conversation_id: "30000000-0000-4000-8000-000000000002",
          uuid: "evt-conversation-reset-2",
        } as unknown as SDKMessage);
        harness.query.emit(
          makeSuccessfulResult("30000000-0000-4000-8000-000000000002", {
            usage: {
              cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 0,
              inference_geo: "global",
              input_tokens: 500,
              fallback_credit: null,
              iterations: [],
              output_tokens_details: { thinking_tokens: 0 },
              output_tokens: 10,
              server_tool_use: { web_fetch_requests: 0, web_search_requests: 0 },
              service_tier: "standard",
              speed: "standard",
            },
          }),
        );
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        // Seed an unstopped message on Query 1, replace the query, and verify Query 2 cannot reuse it.
        yield* adapter.sendTurn({ threadId: THREAD_ID, input: "turn 3", attachments: [] });
        harness.query.emit({
          type: "stream_event",
          session_id: "30000000-0000-4000-8000-000000000002",
          parent_tool_use_id: null,
          uuid: "evt-q1-start",
          event: {
            type: "message_start",
            message: {
              id: "msg-q1",
              usage: { input_tokens: 9_000, output_tokens: 0 },
            },
          },
        } as unknown as SDKMessage);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        yield* adapter.stopSession(THREAD_ID);
        yield* adapter.startSession({
          threadId: THREAD_ID,
          provider: ProviderDriverKind.make("claudeAgent"),
          runtimeMode: "full-access",
        });
        yield* adapter.sendTurn({ threadId: THREAD_ID, input: "query 2 turn", attachments: [] });
        const query2 = harness.queries[1];
        assert.isDefined(query2);
        if (!query2) return;
        query2.emit({
          type: "stream_event",
          session_id: "sdk-session-query-2",
          parent_tool_use_id: null,
          uuid: "evt-q2-orphan-delta",
          event: {
            type: "message_delta",
            usage: { output_tokens: 5 },
          },
        } as unknown as SDKMessage);
        query2.emit(makeSuccessfulResult("sdk-session-query-2"));
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        yield* Fiber.interrupt(collector);

        const usages = usageSnapshotsFrom(events);
        assert.deepEqual(
          usages.map((usage) => ({
            usedTokens: usage.usedTokens,
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
          })),
          [
            { usedTokens: 5_000, inputTokens: 5_000, outputTokens: 0 },
            { usedTokens: 7, inputTokens: undefined, outputTokens: 7 },
            { usedTokens: 3_000, inputTokens: 3_000, outputTokens: 0 },
            { usedTokens: 8, inputTokens: undefined, outputTokens: 8 },
            { usedTokens: 4_000, inputTokens: 4_000, outputTokens: 0 },
            { usedTokens: 6, inputTokens: undefined, outputTokens: 6 },
            { usedTokens: 510, inputTokens: 500, outputTokens: 10 },
            { usedTokens: 9_000, inputTokens: 9_000, outputTokens: 0 },
            { usedTokens: 5, inputTokens: undefined, outputTokens: 5 },
          ],
        );
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "clamps preserved delta occupancy to the selected context window and retires the baseline on malformed input counters",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const adapter = yield* ClaudeAdapter;
        const modelSelection = createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-opus-4-7",
          [{ id: "contextWindow", value: "200k" }],
        );
        const observed = yield* adapter.streamEvents.pipe(
          Stream.takeUntil((event) => event.type === "turn.completed"),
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
          input: "clamped delta",
          modelSelection,
          attachments: [],
        });

        const sessionId = "sdk-session-clamped-delta";
        harness.query.emit({
          type: "stream_event",
          session_id: sessionId,
          parent_tool_use_id: null,
          uuid: "evt-clamp-start",
          event: {
            type: "message_start",
            message: {
              id: "msg-clamp",
              usage: {
                input_tokens: 10_000,
                cache_read_input_tokens: 189_900,
                output_tokens: 0,
              },
            },
          },
        } as unknown as SDKMessage);

        // Preserved input (199,900) + output (300) = 200,200 -> clamps to 200,000 with totalProcessedTokens 200,200.
        harness.query.emit({
          type: "stream_event",
          session_id: sessionId,
          parent_tool_use_id: null,
          uuid: "evt-clamp-delta",
          event: {
            type: "message_delta",
            usage: { output_tokens: 300 },
          },
        } as unknown as SDKMessage);

        // A malformed non-numeric input_tokens field must not be treated as omitted
        // and must retire the active message baseline so later deltas cannot reuse it.
        harness.query.emit({
          type: "stream_event",
          session_id: sessionId,
          parent_tool_use_id: null,
          uuid: "evt-malformed-delta",
          event: {
            type: "message_delta",
            usage: { input_tokens: "invalid", output_tokens: 13 },
          },
        } as unknown as SDKMessage);
        harness.query.emit({
          type: "stream_event",
          session_id: sessionId,
          parent_tool_use_id: null,
          uuid: "evt-post-malformed-delta",
          event: {
            type: "message_delta",
            usage: { output_tokens: 14 },
          },
        } as unknown as SDKMessage);

        harness.query.emit(makeSuccessfulResult(sessionId));

        const usages = usageSnapshotsFrom(Array.from(yield* Fiber.join(observed)));
        assert.deepEqual(
          usages.map((usage) => ({
            usedTokens: usage.usedTokens,
            totalProcessedTokens: usage.totalProcessedTokens,
            maxTokens: usage.maxTokens,
            inputTokens: usage.inputTokens,
            cachedInputTokens: usage.cachedInputTokens,
            outputTokens: usage.outputTokens,
          })),
          [
            {
              usedTokens: 199_900,
              totalProcessedTokens: undefined,
              maxTokens: 200_000,
              inputTokens: 199_900,
              cachedInputTokens: 189_900,
              outputTokens: 0,
            },
            {
              usedTokens: 200_000,
              totalProcessedTokens: 200_200,
              maxTokens: 200_000,
              inputTokens: 199_900,
              cachedInputTokens: 189_900,
              outputTokens: 300,
            },
            {
              usedTokens: 13,
              totalProcessedTokens: undefined,
              maxTokens: 200_000,
              inputTokens: undefined,
              cachedInputTokens: undefined,
              outputTokens: 13,
            },
            {
              usedTokens: 14,
              totalProcessedTokens: undefined,
              maxTokens: 200_000,
              inputTokens: undefined,
              cachedInputTokens: undefined,
              outputTokens: 14,
            },
          ],
        );
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "clears active message input baseline across deferred steer segment boundaries within the same turn",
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
        yield* adapter.sendTurn({ threadId: THREAD_ID, input: "initial", attachments: [] });

        const sessionId = "sdk-session-steer-segment";
        // Segment 1 begins a message with 5000 input and finishes via a deferred result
        // (queued_turn_count: 1 -> finalizeTurnSegment) without message_stop.
        harness.query.emit({
          type: "stream_event",
          session_id: sessionId,
          parent_tool_use_id: null,
          uuid: "evt-seg1-start",
          event: {
            type: "message_start",
            message: {
              id: "msg-seg-1",
              usage: { input_tokens: 5_000, output_tokens: 0 },
            },
          },
        } as unknown as SDKMessage);
        harness.query.emit({
          ...makeSuccessfulResult(sessionId),
          queued_turn_count: 1,
          uuid: "evt-seg1-result",
        } as unknown as SDKMessage);

        // Segment 2 (same canonical turnId) receives an orphan output-only delta:
        // finalizeTurnSegment must have cleared Segment 1's 5000 baseline.
        harness.query.emit({
          type: "stream_event",
          session_id: sessionId,
          parent_tool_use_id: null,
          uuid: "evt-seg2-orphan-delta",
          event: {
            type: "message_delta",
            usage: { output_tokens: 7 },
          },
        } as unknown as SDKMessage);
        harness.query.emit(
          makeSuccessfulResult(sessionId, { uuid: "00000000-0000-4000-8000-000000000002" }),
        );

        const usages = usageSnapshotsFrom(Array.from(yield* Fiber.join(observed)));
        assert.deepEqual(
          usages.map((usage) => ({
            usedTokens: usage.usedTokens,
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
          })),
          [
            { usedTokens: 5_000, inputTokens: 5_000, outputTokens: 0 },
            { usedTokens: 7, inputTokens: undefined, outputTokens: 7 },
          ],
        );
      }).pipe(Effect.provide(harness.layer));
    },
  );
});
