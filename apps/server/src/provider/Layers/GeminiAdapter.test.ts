// @effect-diagnostics nodeBuiltinImport:off
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  ApprovalRequestId,
  GeminiSettings,
  MessageId,
  ProviderDriverKind,
  ProviderInstanceId,
  SubagentRuntimeId,
  ThreadId,
  TurnId,
  type ChatAttachment,
  type ProviderRuntimeEvent,
  type UsageAccountingSnapshot,
} from "@cafecode/contracts";
import { cafeSecretReference } from "@cafecode/shared/cafeSecrets";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it, vi } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";

import { createAttachmentId, resolveAttachmentPath } from "../../attachmentStore.ts";
import { ServerConfig } from "../../config.ts";
import { fileAttachmentStoragePaths, storeFileAttachment } from "../../fileAttachmentStore.ts";
import * as ManagementMcp from "../../mcp/sessionConnection.ts";
import { ProviderSessionRuntimeRepositoryLive } from "../../persistence/Layers/ProviderSessionRuntime.ts";
import { SqlitePersistenceTest } from "../../persistence/Sqlite.test.fixture.ts";
import { inspectSecretRunnerInstructions } from "../../secrets/runnerInstructions.test.fixture.ts";
import { readSecretRunnerConnection } from "../../secrets/session.ts";
import * as SecretSession from "../../secrets/session.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { buildCafeInstructions } from "../CafeInstructions.ts";
import { ProviderAdapterRegistry } from "../Services/ProviderAdapterRegistry.ts";
import { ProviderService } from "../Services/ProviderService.ts";
import * as GeminiRecords from "../acp/GeminiSubagentRecords.ts";
import * as GeminiWorkflowRecords from "../acp/GeminiWorkflowRecords.ts";
import {
  updateGeminiSubagentFixtureStatus,
  writeGeminiSubagentFixture,
} from "../testUtils/geminiSubagentRecords.ts";
import {
  upsertGeminiWorkflowFixtureStep,
  upsertGeminiWorkflowFixtureSummary,
  writeGeminiWorkflowFixture,
} from "../testUtils/geminiWorkflowRecords.ts";
import { makeAdapterRegistryMock } from "../testUtils/providerAdapterRegistryMock.ts";
import { makeGeminiAdapter } from "./GeminiAdapter.ts";
import { NoOpProviderEventLoggers, ProviderEventLoggers } from "./ProviderEventLoggers.ts";
import { makeProviderServiceLive } from "./ProviderService.ts";
import { ProviderSessionDirectoryLive } from "./ProviderSessionDirectory.ts";

const configLayer = ServerConfig.layerTest(process.cwd(), {
  prefix: "cafecode-gemini-adapter-test-",
}).pipe(Layer.provideMerge(NodeServices.layer));
const fixtureFile = fileURLToPath(new URL("../testUtils/geminiAcpFixture.cjs", import.meta.url));
const decodeJsonText = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const decodeGeminiSettings = Schema.decodeUnknownSync(GeminiSettings);

const makeFixtureAdapter = Effect.fnUntraced(function* (
  environment: NodeJS.ProcessEnv = {},
  nativeHome?: string,
) {
  const config = yield* ServerConfig;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // Exercise the real stdio transport even on Windows, without relying on
  // shell launchers or adding a test-only adapter injection.
  const fixtureSpawner = ChildProcessSpawner.make((command) => {
    if (command._tag !== "StandardCommand" || command.command !== process.execPath) {
      return spawner.spawn(command);
    }
    return spawner.spawn(
      ChildProcess.make(process.execPath, [fixtureFile, ...command.args], {
        ...command.options,
        env: {
          ...command.options.env,
          CAFE_GEMINI_FIXTURE_NATIVE_VERSION: "1.5.16",
          ...environment,
        },
      }),
    );
  });
  const instanceId = ProviderInstanceId.make("gemini-fixture");
  const threadId = ThreadId.make("gemini-thread");
  const modelSelection = {
    instanceId,
    model: "gemini-4-neon",
    options: [{ id: "reasoningEffort", value: "low" }],
  };
  const adapter = yield* makeGeminiAdapter(
    Schema.decodeUnknownSync(GeminiSettings)({ enabled: true, binaryPath: process.execPath }),
    { instanceId, nativeHome },
  ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fixtureSpawner));
  return {
    adapter,
    instanceId,
    modelSelection,
    threadId,
    start: { threadId, cwd: config.cwd, runtimeMode: "full-access", modelSelection } as const,
  };
});

it.live(
  "mounts a distinct Cafe MCP bridge on Gemini open and resume and retires both bindings",
  () =>
    Effect.gen(function* () {
      const retired: string[] = [];
      let nextBinding = 1;
      const bind = yield* Effect.acquireRelease(
        Effect.sync(() =>
          vi.spyOn(ManagementMcp, "makeManagementMcpSession").mockImplementation(() => {
            const generation = nextBinding++;
            const name = `cafe-code-fixture-${generation}`;
            return Effect.succeed({
              name,
              launch: {
                command: process.execPath,
                args: [`fixture-bridge-${generation}`, `fixture-connection-${generation}`],
                env: { ELECTRON_RUN_AS_NODE: "1" },
              },
              dispose: Effect.sync(() => {
                retired.push(name);
              }),
            });
          }),
        ),
        (spy) => Effect.sync(() => void spy.mockRestore()),
      );
      const { adapter, threadId, instanceId, start } = yield* makeFixtureAdapter({
        CAFE_GEMINI_FIXTURE_EXPECT_MANAGEMENT_MCP: "true",
      });
      const opened = yield* adapter.startSession(start);
      assert.isDefined(opened.resumeCursor);
      assert.deepEqual(retired, []);
      yield* adapter.stopSession(threadId);
      assert.deepEqual(retired, ["cafe-code-fixture-1"]);

      yield* adapter.startSession({ ...start, resumeCursor: opened.resumeCursor });
      assert.deepEqual(bind.mock.calls, [
        [{ threadId, providerInstanceId: instanceId }],
        [{ threadId, providerInstanceId: instanceId }],
      ]);
      assert.deepEqual(retired, ["cafe-code-fixture-1"]);
      yield* adapter.stopSession(threadId);
      assert.deepEqual(retired, ["cafe-code-fixture-1", "cafe-code-fixture-2"]);
    }).pipe(Effect.provide(configLayer)),
);

it.live("publishes exact Gemini context on opening and idle model configuration", () =>
  Effect.gen(function* () {
    const { adapter, threadId, modelSelection, start } = yield* makeFixtureAdapter({
      CAFE_GEMINI_FIXTURE_CONTEXT_SAMPLES: "true",
    });
    const events: ProviderRuntimeEvent[] = [];
    const approval = yield* Deferred.make<ApprovalRequestId>();
    const completed = yield* Deferred.make<void>();
    yield* Stream.runForEach(adapter.streamEvents, (event) =>
      Effect.gen(function* () {
        events.push(event);
        if (event.type === "request.opened" && event.requestId) {
          yield* Deferred.succeed(approval, ApprovalRequestId.make(event.requestId));
        }
        if (event.type === "turn.completed") yield* Deferred.succeed(completed, undefined);
      }),
    ).pipe(Effect.forkScoped({ startImmediately: true }));

    const opened = yield* adapter.startSession(start);
    const foreground = yield* adapter.sendTurn({
      threadId,
      input: "Hello Gemini",
      modelSelection: { ...modelSelection, options: [{ id: "reasoningEffort", value: "high" }] },
    });
    yield* adapter.respondToRequest(threadId, yield* Deferred.await(approval), "accept");
    yield* Deferred.await(completed);

    const observations = events.filter((event) => event.type === "thread.token-usage.updated");
    assert.deepEqual(
      observations.map(({ turnId, payload, subagentRuntimeId }) => ({
        turnId,
        subagentRuntimeId,
        ...payload.usage,
      })),
      [
        {
          turnId: undefined,
          subagentRuntimeId: opened.subagentRuntimeId,
          usedTokens: 0,
          maxTokens: 1_000,
        },
        {
          turnId: undefined,
          subagentRuntimeId: opened.subagentRuntimeId,
          usedTokens: 8,
          maxTokens: 1_000,
        },
        {
          turnId: foreground.turnId,
          subagentRuntimeId: opened.subagentRuntimeId,
          usedTokens: 23,
          maxTokens: 1_000,
        },
      ],
    );
    const readyIndex = events.findIndex(
      (event) => event.type === "session.state.changed" && event.payload.state === "ready",
    );
    assert.isAtLeast(readyIndex, 0);
    assert.isAbove(events.indexOf(observations[0]!), readyIndex);
  }).pipe(Effect.provide(configLayer)),
);

it.live("cancels ambiguous Gemini executions and displays the exact remaining command", () =>
  Effect.gen(function* () {
    const { adapter, threadId, start } = yield* makeFixtureAdapter();
    const events = yield* Queue.unbounded<ProviderRuntimeEvent>();
    yield* Stream.runForEach(adapter.streamEvents, (event) =>
      Effect.gen(function* () {
        if (event.type === "request.opened" || event.type === "turn.completed") {
          yield* Queue.offer(events, event);
        }
      }),
    ).pipe(Effect.forkScoped({ startImmediately: true }));

    yield* adapter.startSession(start);
    const { turnId } = yield* adapter.sendTurn({ threadId, input: "Check execution approvals" });
    // The fixture requires two actual cancellations before issuing this
    // command. A title or a conflicting alias must not open an approval.
    const opened = yield* Queue.take(events);
    if (opened.type !== "request.opened" || !opened.requestId) {
      throw new Error("Expected the qualified Gemini execution request.");
    }
    assert.equal(opened.turnId, turnId);
    assert.equal(opened.payload.detail, '"\\ufeffls\\u202e\\n"');
    assert.deepEqual(opened.payload.args, {});
    assert.isTrue(opened.payload.suppressAlwaysAllowRule);
    yield* adapter.respondToRequest(threadId, ApprovalRequestId.make(opened.requestId), "accept");
    const completed = yield* Queue.take(events);
    if (completed.type !== "turn.completed") throw new Error("Unexpected additional approval.");
    assert.equal(completed.turnId, turnId);
    assert.equal(completed.payload.state, "completed");
    yield* adapter.stopSession(threadId);
  }).pipe(Effect.provide(configLayer)),
);

it.live(
  "delivers a qualified Gemini prompt, permits only its one-time approval, and stops the resumed owner",
  () =>
    Effect.gen(function* () {
      const { adapter, threadId, instanceId, modelSelection, start } = yield* makeFixtureAdapter();

      const approval = yield* Deferred.make<ApprovalRequestId>();
      const completed = yield* Deferred.make<void>();
      const resumedText = yield* Deferred.make<void>();
      const deltas: string[] = [];
      const usage: number[] = [];
      const accounting: UsageAccountingSnapshot[] = [];
      yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.gen(function* () {
          assert.equal(event.threadId, threadId);
          assert.equal(event.providerInstanceId, instanceId);
          if (event.type === "request.opened") {
            assert.equal(event.payload.detail, "ls");
            if (!event.requestId) throw new Error("Expected the native approval request identity.");
            yield* Deferred.succeed(approval, ApprovalRequestId.make(event.requestId));
          }
          if (event.type === "content.delta") {
            deltas.push(event.payload.delta);
            if (event.payload.delta === "Resumed foreground turn is running.") {
              yield* Deferred.succeed(resumedText, undefined);
            }
          }
          if (event.type === "thread.token-usage.updated") {
            usage.push(event.payload.usage.usedTokens ?? -1);
          }
          if (event.type === "thread.usage-accounting.updated") accounting.push(event.payload);
          if (event.type === "turn.completed" && event.payload.state === "completed") {
            yield* Deferred.succeed(completed, undefined);
          }
        }),
      ).pipe(Effect.forkScoped({ startImmediately: true }));

      const opened = yield* adapter.startSession(start);
      assert.isDefined(opened.resumeCursor);
      const first = yield* adapter.sendTurn({ threadId, input: "Hello Gemini", modelSelection });
      assert.deepEqual(first.resolvedGeminiConfiguration, {
        model: "gemini-4-neon",
        effort: "low",
      });
      const requestId = yield* Deferred.await(approval);
      yield* adapter.respondToRequest(threadId, requestId, "acceptForSession").pipe(Effect.flip);
      yield* adapter.respondToRequest(threadId, requestId, "accept");
      yield* Deferred.await(completed);
      assert.deepEqual(deltas, ["Using low effort and one-time approval."]);
      assert.deepEqual(usage, [23]);
      assert.deepEqual(
        accounting.map(({ scopeId: _, ...sample }) => sample),
        [
          {
            revision: 1,
            completeness: "complete",
            models: [
              {
                model: "gemini-4-neon",
                inputTokens: 9_230,
                cachedInputTokens: 0,
                cacheWriteInputTokens: 0,
                outputTokens: 509,
                reasoningOutputTokens: 393,
              },
            ],
          },
        ],
      );
      yield* adapter.stopSession(threadId);

      yield* adapter
        .startSession({
          ...start,
          threadId: ThreadId.make("foreign-thread"),
          resumeCursor: opened.resumeCursor,
        })
        .pipe(Effect.flip);
      yield* adapter.startSession({ ...start, resumeCursor: opened.resumeCursor });
      const resumed = yield* adapter.sendTurn({ threadId, input: "Continue" });
      yield* Deferred.await(resumedText);
      yield* adapter.interruptTurn(threadId, TurnId.make("stale-turn"));
      assert.isTrue(yield* adapter.hasSession(threadId));
      yield* adapter.interruptTurn(threadId, resumed.turnId);
      assert.isFalse(yield* adapter.hasSession(threadId));
    }).pipe(Effect.provide(configLayer)),
);

it.live(
  "delivers attachment-only Markdown as validated text context without native image support",
  () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig;
      const { adapter, threadId, start } = yield* makeFixtureAdapter({
        CAFE_GEMINI_FIXTURE_ECHO_PROMPT: "true",
      });
      const source = Buffer.from(
        "# Private reference\r\n\r\nMarkdown attachment café 日本語 😀\r\n",
      );
      const attachment = yield* Effect.promise(() =>
        storeFileAttachment({
          attachmentsDir: config.attachmentsDir,
          threadId,
          name: "reference.md",
          mimeType: "text/markdown",
          bytes: source,
        }),
      );
      const completed = yield* Deferred.make<void>();
      const replies: string[] = [];
      yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.gen(function* () {
          if (event.type === "content.delta") replies.push(event.payload.delta);
          if (event.type === "turn.completed" && event.payload.state === "completed") {
            yield* Deferred.succeed(completed, undefined);
          }
        }),
      ).pipe(Effect.forkScoped({ startImmediately: true }));

      // The synthetic native peer deliberately advertises no image capability.
      // Echoing the actual transported prompt keeps this assertion outside the
      // adapter: a valid file-only send must reach ACP as metadata-only text,
      // without inlining private bytes or requiring optional image support.
      yield* adapter.startSession(start);
      yield* adapter.sendTurn({ threadId, attachments: [attachment] });
      yield* Deferred.await(completed);
      const blocks = decodeJsonText(replies.join("")) as Array<{ type: string; text: string }>;
      assert.lengthOf(blocks, 1);
      const block = blocks[0]!;
      assert.deepEqual(Object.keys(block).sort(), ["text", "type"]);
      assert.equal(block.type, "text");
      assert.notInclude(block.text, source.toString("utf8"));
      // The manifest's JSON inventory is the attachment contract. Surrounding
      // guidance can evolve without changing the file's identity or transport.
      const inventoryLine = block.text.split("\n").find((line) => /^\[.*\]$/u.test(line));
      assert.isDefined(inventoryLine);
      const inventory = decodeJsonText(inventoryLine!) as Array<Record<string, unknown>>;
      assert.lengthOf(inventory, 1);
      const entry = inventory[0]!;
      assert.deepInclude(entry, {
        name: "reference.md",
        mimeType: "text/markdown",
        sizeBytes: source.byteLength,
      });
      const providerPath = entry.path;
      assert.isString(providerPath);
      assert.equal(path.dirname(providerPath as string), config.attachmentsDir);
      assert.equal(path.extname(providerPath as string), ".md");
      assert.deepEqual(yield* Effect.promise(() => readFile(providerPath as string)), source);

      // A successful first delivery must not turn its derivative into authority
      // for later sends. Same-size replacement leaves all renderer metadata
      // intact, so only the stored content commitment can reject this change.
      const storage = fileAttachmentStoragePaths(config.attachmentsDir, attachment.id);
      yield* Effect.promise(() => writeFile(storage.data, Buffer.alloc(source.byteLength, 0x78)));
      const failure = yield* adapter
        .sendTurn({ threadId, attachments: [attachment] })
        .pipe(Effect.flip);
      assert.equal(failure._tag, "ProviderAdapterValidationError");
      if (failure._tag === "ProviderAdapterValidationError") {
        assert.equal(failure.issue, "A Gemini file attachment could not be prepared.");
      }
      yield* adapter.stopSession(threadId);
    }).pipe(Effect.provide(configLayer)),
);

it.live(
  "guides 1.6.1 media-only reads through the private inventory without inlining file contents",
  () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig;
      const { adapter, threadId, start } = yield* makeFixtureAdapter({
        CAFE_GEMINI_FIXTURE_NATIVE_VERSION: "1.6.1",
        CAFE_GEMINI_FIXTURE_ECHO_PROMPT: "true",
      });
      const bytes = Buffer.from("private synthetic media data");
      const attachment = yield* Effect.promise(() =>
        storeFileAttachment({
          attachmentsDir: config.attachmentsDir,
          threadId,
          name: "clip.mp4",
          mimeType: "video/mp4",
          bytes,
        }),
      );
      const completed = yield* Deferred.make<void>();
      const replies: string[] = [];
      yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.gen(function* () {
          if (event.type === "content.delta") replies.push(event.payload.delta);
          if (event.type === "turn.completed") yield* Deferred.succeed(completed, undefined);
        }),
      ).pipe(Effect.forkScoped({ startImmediately: true }));
      yield* adapter.startSession(start);
      yield* adapter.sendTurn({ threadId, attachments: [attachment] });
      yield* Deferred.await(completed);
      const blocks = decodeJsonText(replies.join("")) as Array<{ type: string; text: string }>;
      assert.lengthOf(blocks, 1);
      const manifest = blocks[0]!.text;
      assert.include(manifest, "read_file");
      assert.include(manifest, "clip.mp4");
      assert.notInclude(manifest, bytes.toString("utf8"));
      assert.notInclude(manifest, bytes.toString("base64"));
      yield* adapter.stopSession(threadId);
    }).pipe(Effect.provide(configLayer)),
);

it.live("only sends a standalone Gemini compact while the current session offers it", () =>
  Effect.gen(function* () {
    const { adapter, threadId, start } = yield* makeFixtureAdapter({
      CAFE_GEMINI_FIXTURE_COMMANDS: "true",
      CAFE_GEMINI_FIXTURE_NATIVE_VERSION: "1.6.4",
    });
    const replies: string[] = [];
    const completed = yield* Deferred.make<void>();
    yield* Stream.runForEach(adapter.streamEvents, (event) =>
      Effect.gen(function* () {
        if (event.type === "content.delta") replies.push(event.payload.delta);
        if (event.type === "turn.completed") yield* Deferred.succeed(completed, undefined);
      }),
    ).pipe(Effect.forkScoped({ startImmediately: true }));

    yield* adapter.startSession(start);
    for (const input of ["/compact more", "/login", "/usage"]) {
      yield* adapter.sendTurn({ threadId, input }).pipe(Effect.flip);
    }
    yield* adapter.sendTurn({ threadId, input: " /COMPACT " });
    yield* Deferred.await(completed);
    assert.deepEqual(replies, ["Context is already small."]);
    // A successful first call must not grant permission after withdrawal.
    yield* adapter.sendTurn({ threadId, input: "/compact" }).pipe(Effect.flip);
    yield* adapter.stopSession(threadId);
  }).pipe(Effect.provide(configLayer)),
);

it.live("keeps an assistant message open across updates to a running Gemini tool", () =>
  Effect.gen(function* () {
    const { adapter, threadId, start } = yield* makeFixtureAdapter();
    const events: ProviderRuntimeEvent[] = [];
    const completed = yield* Deferred.make<void>();
    yield* Stream.runForEach(adapter.streamEvents, (event) =>
      Effect.gen(function* () {
        events.push(event);
        if (event.type === "turn.completed") yield* Deferred.succeed(completed, undefined);
      }),
    ).pipe(Effect.forkScoped({ startImmediately: true }));

    yield* adapter.startSession(start);
    const { turnId } = yield* adapter.sendTurn({ threadId, input: "Stream while a command runs" });
    yield* Deferred.await(completed);

    const deltas = events
      .filter((event) => event.type === "content.delta")
      .filter((event) => event.turnId === turnId);
    const [intro, ...reply] = deltas;
    assert.equal(intro?.payload.delta, "I’ll check the pull request.");
    assert.isDefined(intro?.itemId);
    const replyId = reply[0]?.itemId;
    assert.isDefined(replyId);
    assert.notEqual(replyId, intro?.itemId);
    assert.deepEqual(
      reply.map((event) => event.itemId),
      [replyId, replyId, replyId],
    );
    assert.equal(
      reply.map((event) => event.payload.delta).join(""),
      "Merged [PR #110](https://example.test/owner/repo/pull/110). Verified.",
    );

    const toolEvents = events.filter((event) => event.itemId === "fixture-streaming-command");
    assert.deepEqual(
      toolEvents.map((event) => event.type),
      ["item.started", "item.completed"],
    );
    assert.isBelow(events.indexOf(toolEvents[0]!), events.indexOf(reply[0]!));
    assert.isAbove(events.indexOf(toolEvents[1]!), events.indexOf(reply[1]!));
    assert.isBelow(events.indexOf(toolEvents[1]!), events.indexOf(reply[2]!));
    const replyCompletion = events.filter(
      (event) => event.type === "item.completed" && event.itemId === replyId,
    );
    assert.lengthOf(replyCompletion, 1);
    assert.isAbove(events.indexOf(replyCompletion[0]!), events.indexOf(reply[2]!));
  }).pipe(Effect.provide(configLayer)),
);

it.live("separates later Gemini text even when the steer RPC finishes before the reply", () =>
  Effect.gen(function* () {
    const { adapter, threadId, start } = yield* makeFixtureAdapter();
    const initial = yield* Deferred.make<void>();
    const completed = yield* Deferred.make<void>();
    const events: ProviderRuntimeEvent[] = [];
    yield* Stream.runForEach(adapter.streamEvents, (event) =>
      Effect.gen(function* () {
        events.push(event);
        if (event.type === "content.delta") yield* Deferred.succeed(initial, undefined);
        if (event.type === "turn.completed") yield* Deferred.succeed(completed, undefined);
      }),
    ).pipe(Effect.forkScoped({ startImmediately: true }));

    yield* adapter.startSession(start);
    const { turnId } = yield* adapter.sendTurn({ threadId, input: "Start the steering fixture" });
    yield* Deferred.await(initial);
    yield* adapter.steerTurn({
      threadId,
      expectedTurnId: turnId,
      messageId: MessageId.make("early-settlement"),
      intentSequence: 103,
      input: "Settle before replying",
    });
    yield* Deferred.await(completed);

    // Reconstruct the two bubbles by their real projection keys. A late
    // reply must neither extend the first bubble nor fragment each chunk.
    const bubbles = new Map<string, string>();
    for (const event of events) {
      if (event.type !== "content.delta") continue;
      assert.equal(event.turnId, turnId);
      assert.isDefined(event.itemId);
      bubbles.set(event.itemId!, (bubbles.get(event.itemId!) ?? "") + event.payload.delta);
    }
    assert.deepEqual(
      [...bubbles.values()],
      ["Initial foreground output.", "Here is the updated plan."],
    );
    assert.deepEqual(
      events.flatMap((event) =>
        event.type === "turn.steer.gemini-settled" ? [event.payload.outcome] : [],
      ),
      ["completed"],
    );
    assert.lengthOf(
      events.filter((event) => event.type === "turn.completed"),
      1,
    );
  }).pipe(Effect.provide(configLayer)),
);

for (const change of ["model", "effort"]) {
  it.live(`defers Gemini steers after a native ${change} change without stopping the root`, () =>
    Effect.gen(function* () {
      const { adapter, threadId, modelSelection, start } = yield* makeFixtureAdapter({
        CAFE_GEMINI_FIXTURE_NATIVE_VERSION: "1.6.1",
      });
      const changed = yield* Deferred.make<void>();
      yield* Stream.runForEach(adapter.streamEvents, (event) =>
        event.type === "content.delta" && event.payload.delta === "Native configuration changed."
          ? Deferred.succeed(changed, undefined)
          : Effect.void,
      ).pipe(Effect.forkScoped({ startImmediately: true }));
      yield* adapter.startSession(start);
      const root = yield* adapter.sendTurn({
        threadId,
        input: `Change native ${change}`,
        modelSelection,
      });
      yield* Deferred.await(changed);
      const failure = yield* adapter
        .steerTurn({
          threadId,
          expectedTurnId: root.turnId,
          input: "Keep this for the configured model",
        })
        .pipe(Effect.flip);
      assert.equal(failure._tag, "ProviderAdapterRequestError");
      if (failure._tag === "ProviderAdapterRequestError") {
        assert.equal(failure.remoteErrorTag, "gemini-follow-up-not-admitted");
      }
      const [session] = yield* adapter.listSessions();
      assert.equal(session?.activeTurnId, root.turnId);
      assert.isTrue(session?.scheduledSteerBlocked);
      yield* adapter.stopSession(threadId);
    }).pipe(Effect.provide(configLayer)),
  );
}

it.live(
  "keeps a Gemini turn active until its admitted follow-up and separates background output",
  () =>
    Effect.gen(function* () {
      const { adapter, threadId, modelSelection, start } = yield* makeFixtureAdapter();
      const initialOutput = yield* Deferred.make<void>();
      const firstFollowUpOutput = yield* Deferred.make<void>();
      const firstSteerSubmitted = yield* Deferred.make<void>();
      const secondSteerSubmitted = yield* Deferred.make<void>();
      const firstSteerSettled = yield* Deferred.make<void>();
      const approval = yield* Deferred.make<ApprovalRequestId>();
      const terminal = yield* Deferred.make<void>();
      const nextTerminal = yield* Deferred.make<void>();
      const background = yield* Deferred.make<ProviderRuntimeEvent>();
      const events: ProviderRuntimeEvent[] = [];
      yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.gen(function* () {
          events.push(event);
          if (
            event.type === "content.delta" &&
            event.payload.delta === "Initial foreground output."
          ) {
            yield* Deferred.succeed(initialOutput, undefined);
          }
          if (
            event.type === "content.delta" &&
            event.payload.delta === "Follow-up reached the agent."
          ) {
            yield* Deferred.succeed(firstFollowUpOutput, undefined);
          }
          if (event.type === "request.opened" && event.requestId) {
            yield* Deferred.succeed(approval, ApprovalRequestId.make(event.requestId));
          }
          if (event.type === "turn.steer.gemini-submitted") {
            yield* Deferred.succeed(
              event.payload.intentSequence === 101 ? firstSteerSubmitted : secondSteerSubmitted,
              undefined,
            );
          }
          if (event.type === "turn.steer.gemini-settled" && event.payload.intentSequence === 101) {
            yield* Deferred.succeed(firstSteerSettled, undefined);
          }
          if (event.type === "turn.completed") {
            const target = (yield* Deferred.isDone(terminal)) ? nextTerminal : terminal;
            yield* Deferred.succeed(target, undefined);
          }
          if (
            event.type === "item.updated" &&
            event.payload.detail === "Background task finished."
          ) {
            yield* Deferred.succeed(background, event);
          }
        }),
      ).pipe(Effect.forkScoped({ startImmediately: true }));

      yield* adapter.startSession(start);
      const root = yield* adapter.sendTurn({ threadId, input: "Start the steering fixture" });
      yield* Deferred.await(initialOutput);
      const firstMessageId = MessageId.make("gemini-first-steer");
      const secondMessageId = MessageId.make("gemini-second-steer");
      const followUp = yield* adapter.steerTurn({
        threadId,
        expectedTurnId: root.turnId,
        messageId: firstMessageId,
        intentSequence: 101,
        input: "Deliver this follow-up",
      });
      assert.equal(followUp.turnId, root.turnId);
      yield* Deferred.await(firstFollowUpOutput);
      yield* Deferred.await(firstSteerSubmitted);
      const submissions = () =>
        events.flatMap((event) =>
          event.type === "turn.steer.gemini-submitted"
            ? [{ turnId: event.turnId, ...event.payload }]
            : [],
        );
      const firstSubmission = {
        turnId: root.turnId,
        messageId: firstMessageId,
        intentSequence: 101,
      };
      assert.deepEqual(submissions(), [firstSubmission]);
      assert.isFalse(events.some((event) => event.type === "turn.steer.gemini-settled"));
      const secondFollowUp = yield* adapter.steerTurn({
        threadId,
        expectedTurnId: root.turnId,
        messageId: secondMessageId,
        intentSequence: 109,
        input: "Deliver a second follow-up",
      });
      assert.equal(secondFollowUp.turnId, root.turnId);

      // The follow-up's actual native callback holds its RPC open after the
      // earlier RPCs have ended. No clock or mock of the adapter decides ordering.
      const request = yield* Deferred.await(approval);
      yield* Deferred.await(secondSteerSubmitted);
      yield* Deferred.await(firstSteerSettled);
      assert.isFalse(yield* Deferred.isDone(terminal));
      assert.deepEqual(submissions(), [
        firstSubmission,
        { turnId: root.turnId, messageId: secondMessageId, intentSequence: 109 },
      ]);
      // The cancelled first request has its own outcome while the newest
      // request and the grouped turn remain active at the native approval.
      const steerOutcomes = () =>
        events.flatMap((event) =>
          event.type === "turn.steer.gemini-settled"
            ? [{ turnId: event.turnId, ...event.payload }]
            : [],
        );
      const firstOutcome = {
        turnId: root.turnId,
        messageId: firstMessageId,
        intentSequence: 101,
        outcome: "cancelled",
        stopReason: "cancelled",
      } as const;
      assert.deepEqual(steerOutcomes(), [firstOutcome]);
      yield* adapter.respondToRequest(threadId, request, "accept");
      yield* Deferred.await(terminal);
      assert.deepEqual(steerOutcomes(), [
        firstOutcome,
        {
          turnId: root.turnId,
          messageId: secondMessageId,
          intentSequence: 109,
          outcome: "completed",
          stopReason: "end_turn",
        },
      ]);

      const next = yield* adapter.sendTurn({
        threadId,
        input: "Start the next foreground",
        modelSelection: { ...modelSelection, options: [{ id: "reasoningEffort", value: "high" }] },
      });
      const detached = yield* Deferred.await(background);
      yield* Deferred.await(nextTerminal);
      assert.equal(detached.turnId, root.turnId);
      assert.notEqual(next.turnId, root.turnId);

      const transcript = events.flatMap((event) => {
        if (event.turnId !== root.turnId) return [];
        if (event.type === "content.delta") return [event.payload.delta];
        if (event.type === "turn.completed") return [`terminal:${event.payload.state}`];
        return [];
      });
      assert.deepEqual(transcript, [
        "Initial foreground output.",
        "Follow-up reached the agent.",
        "Second follow-up reached the agent.",
        "terminal:completed",
      ]);
      // A turn can span several user bubbles. Projection keys assistant text
      // by item ID, so checking the words alone would miss a reply appended
      // above its steer. Each new item must also close the previous stream.
      const items = events.filter((event) => event.turnId === root.turnId);
      const replies = items.filter((event) => event.type === "content.delta");
      const replyIds = replies.map((event) => event.itemId);
      assert.notInclude(replyIds, undefined);
      assert.equal(new Set(replyIds).size, 3);
      assert.deepEqual(
        items
          .filter((event) => replyIds.includes(event.itemId))
          .map((event) => [event.type, event.itemId]),
        replyIds.flatMap((id) => [
          ["item.started", id],
          ["content.delta", id],
          ["item.completed", id],
        ]),
      );
      const accounting = events.filter((event) => event.type === "thread.usage-accounting.updated");
      assert.deepEqual(
        accounting.map(({ turnId, payload: { scopeId: _, ...sample } }) => ({ turnId, ...sample })),
        [
          {
            turnId: root.turnId,
            revision: 1,
            completeness: "partial",
            models: [
              {
                model: "gemini-4-neon",
                inputTokens: 9_839,
                cachedInputTokens: 7_173,
                cacheWriteInputTokens: 0,
                outputTokens: 29,
                reasoningOutputTokens: 27,
              },
            ],
          },
        ],
      );
    }).pipe(Effect.provide(configLayer)),
);

it.live(
  "retains only an exact running workflow across root completion until its own terminal update",
  () =>
    Effect.gen(function* () {
      const { adapter, threadId, start } = yield* makeFixtureAdapter({
        CAFE_GEMINI_FIXTURE_BACKGROUND_WORKFLOW: "true",
      });
      const completed = yield* Deferred.make<void>();
      const nextCompleted = yield* Deferred.make<void>();
      const events: ProviderRuntimeEvent[] = [];
      yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.gen(function* () {
          events.push(event);
          if (event.type === "turn.completed") {
            const target = (yield* Deferred.isDone(completed)) ? nextCompleted : completed;
            yield* Deferred.succeed(target, undefined);
          }
        }),
      ).pipe(Effect.forkScoped({ startImmediately: true }));

      yield* adapter.startSession(start);
      const root = yield* adapter.sendTurn({ threadId, input: "Start the background workflow" });
      yield* Deferred.await(completed);
      type ToolEvent = Extract<
        ProviderRuntimeEvent,
        { readonly type: "item.started" | "item.updated" | "item.completed" }
      >;
      const workflowEvents = () =>
        events.filter(
          (event): event is ToolEvent =>
            (event.type === "item.started" ||
              event.type === "item.updated" ||
              event.type === "item.completed") &&
            event.itemId?.startsWith("fixture-workflow-") === true,
        );

      // ACP pending and running statuses share Cafe's inProgress display
      // status. Only the independently observed native running status grants
      // the detached-work marker when this exact root normally completes.
      const initial = workflowEvents();
      assert.deepEqual(
        initial.map((event) => [event.type, String(event.itemId), event.payload.status]),
        [
          ["item.started", "fixture-workflow-running", "inProgress"],
          ["item.started", "fixture-workflow-pending", "inProgress"],
          ["item.started", "fixture-workflow-finished", "inProgress"],
          ["item.completed", "fixture-workflow-finished", "completed"],
          ["item.updated", "fixture-workflow-running", "inProgress"],
        ],
      );
      const started = initial[0]!;
      const promoted = initial.at(-1)!;
      assert.isDefined(started.subagentRuntimeId);
      assert.equal(promoted.subagentRuntimeId, started.subagentRuntimeId);
      assert.equal(promoted.turnId, root.turnId);
      assert.deepInclude(promoted.payload.data, { geminiDetachedToolVersion: 1 });
      for (const event of initial.slice(0, -1)) {
        assert.equal(event.turnId, root.turnId);
        assert.notProperty(event.payload.data ?? {}, "geminiDetachedToolVersion");
      }
      const rootCompleted = events.find(
        (event) => event.type === "turn.completed" && event.turnId === root.turnId,
      )!;
      assert.isBelow(events.indexOf(promoted), events.indexOf(rootCompleted));

      const next = yield* adapter.sendTurn({ threadId, input: "Continue the foreground" });
      yield* Deferred.await(nextCompleted);
      assert.notEqual(next.turnId, root.turnId);
      const terminals = workflowEvents().filter(
        (event) => event.type === "item.completed" && event.itemId === "fixture-workflow-running",
      );
      assert.lengthOf(terminals, 1);
      const terminal = terminals[0]!;
      assert.equal(terminal.turnId, root.turnId);
      assert.equal(terminal.subagentRuntimeId, started.subagentRuntimeId);
      assert.equal(terminal.payload.status, "completed");
      assert.deepInclude(terminal.payload.data, { geminiDetachedToolVersion: 1 });
      assert.lengthOf(
        workflowEvents().filter((event) => event.type === "item.updated"),
        1,
      );

      // The exact terminal must retire its binding once. Neither the already
      // completed tool nor the merely pending control can keep old-turn Stop
      // authority after that retirement or close the newer idle native owner.
      yield* adapter.interruptTurn(threadId, root.turnId);
      assert.isTrue(yield* adapter.hasSession(threadId));
      yield* adapter.stopSession(threadId);
    }).pipe(Effect.provide(configLayer)),
);

it.live("reaps only the exact Gemini owner after its detached workflow has ended", () =>
  Effect.gen(function* () {
    const { adapter, threadId, start } = yield* makeFixtureAdapter({
      CAFE_GEMINI_FIXTURE_BACKGROUND_WORKFLOW: "true",
      CAFE_GEMINI_FIXTURE_ONLY_RUNNING_WORKFLOW: "true",
    });
    const rootCompleted = yield* Deferred.make<void>();
    const nextCompleted = yield* Deferred.make<void>();
    yield* Stream.runForEach(adapter.streamEvents, (event) =>
      Effect.gen(function* () {
        if (event.type !== "turn.completed") return;
        const completed = (yield* Deferred.isDone(rootCompleted)) ? nextCompleted : rootCompleted;
        yield* Deferred.succeed(completed, undefined);
      }),
    ).pipe(Effect.forkScoped({ startImmediately: true }));

    const { subagentRuntimeId } = yield* adapter.startSession(start);
    if (subagentRuntimeId === undefined) throw new Error("Expected the exact workflow owner.");
    yield* adapter.sendTurn({ threadId, input: "Start the background workflow" });
    yield* Deferred.await(rootCompleted);
    // The native workflow is now the sole live work. The idle reaper must
    // keep its process available to receive the workflow's eventual result.
    assert.isFalse(yield* adapter.reapIdleSession(threadId, subagentRuntimeId));

    // The fixture completes the old tool during the next foreground prompt.
    // Reaping becomes eligible again once that exact terminal is observed.
    yield* adapter.sendTurn({ threadId, input: "Continue the foreground" });
    yield* Deferred.await(nextCompleted);
    const staleOwner = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000018");
    assert.isFalse(yield* adapter.reapIdleSession(threadId, staleOwner));
    assert.isTrue(yield* adapter.hasSession(threadId));
    assert.isTrue(yield* adapter.reapIdleSession(threadId, subagentRuntimeId));
    assert.isFalse(yield* adapter.hasSession(threadId));
  }).pipe(Effect.provide(configLayer)),
);

it.live(
  "keeps confirmed Gemini children on their spawning turn across idle, wake, and resume",
  () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig;
      const geminiDir = path.join(config.stateDir, "private-gemini");
      const sessionId = "00000000-0000-4000-8000-000000000001";
      const reviewer = "00000000-0000-4000-8000-000000000002";
      const verifier = "00000000-0000-4000-8000-000000000003";
      const release = "00000000-0000-4000-8000-000000000004";
      yield* Effect.sync(() =>
        writeGeminiSubagentFixture({
          geminiDir,
          sessionId,
          children: [
            { childId: reviewer, spawnCallId: "call_9", role: "Reviewer", status: "active" },
            { childId: verifier, spawnCallId: "call_9", role: "Verifier", status: "active" },
            {
              childId: release,
              spawnCallId: "call_11",
              role: "Release reviewer",
              status: "active",
            },
            // These native records exist, but one ACP call belongs to a foreign
            // session and the other is an ordinary background-task operation.
            {
              childId: "00000000-0000-4000-8000-000000000005",
              spawnCallId: "call_7",
              role: "Foreign reviewer",
              status: "active",
            },
            {
              childId: "00000000-0000-4000-8000-000000000006",
              spawnCallId: "call_8",
              role: "Generic task",
              status: "active",
            },
          ],
        }),
      );
      const { adapter, threadId, instanceId, start } = yield* makeFixtureAdapter(
        {
          CAFE_GEMINI_FIXTURE_NATIVE_VERSION: "1.5.28",
          CAFE_GEMINI_FIXTURE_SUBAGENT_SESSION: sessionId,
        },
        geminiDir,
      );
      const received = yield* Queue.unbounded<void>();
      const events: ProviderRuntimeEvent[] = [];
      yield* Stream.runForEach(adapter.streamEvents, (event) => {
        events.push(event);
        return Queue.offer(received, undefined);
      }).pipe(Effect.forkScoped({ startImmediately: true }));
      const until = (condition: () => boolean) =>
        Effect.gen(function* () {
          while (!condition()) yield* Queue.take(received);
        });
      const tasks = () =>
        events.filter(
          (event) =>
            event.type === "task.started" ||
            event.type === "task.progress" ||
            event.type === "task.completed",
        );
      const childStatus = (childId: string) =>
        tasks().findLast((event) => event.payload.taskId === childId)?.payload.subagent?.status;
      const updateStatus = (childId: string, status: GeminiRecords.GeminiSubagentStatus) =>
        Effect.sync(() => updateGeminiSubagentFixtureStatus({ geminiDir, childId, status }));

      const opened = yield* adapter.startSession(start);
      if (!opened.subagentRuntimeId) throw new Error("Expected a Gemini runtime owner.");
      const root = yield* adapter.sendTurn({ threadId, input: "Delegate the review" });
      yield* until(
        () =>
          events.some((event) => event.type === "turn.completed" && event.turnId === root.turnId) &&
          childStatus(reviewer) === "active" &&
          childStatus(verifier) === "active",
      );
      assert.sameMembers(
        tasks().map((event) => event.payload.taskId),
        [reviewer, verifier],
      );
      assert.sameMembers(
        tasks().map((event) => event.payload.subagent?.label),
        ["Reviewer", "Verifier"],
      );
      // The spawn tool and parent prompt both finished. The children still
      // work independently, without granting the old root any Stop authority.
      assert.isFalse(yield* adapter.reapIdleSession(threadId, opened.subagentRuntimeId));
      yield* adapter.interruptTurn(threadId, root.turnId);
      assert.isTrue(yield* adapter.hasSession(threadId));

      yield* updateStatus(reviewer, "idle");
      yield* updateStatus(verifier, "waiting");
      yield* until(() => childStatus(reviewer) === "idle" && childStatus(verifier) === "waiting");
      assert.isFalse(yield* adapter.reapIdleSession(threadId, opened.subagentRuntimeId));
      yield* updateStatus(verifier, "unknown");
      yield* until(() => childStatus(verifier) === "unknown");
      assert.isFalse(yield* adapter.reapIdleSession(threadId, opened.subagentRuntimeId));

      const foreground = yield* adapter.sendTurn({
        threadId,
        input: "Inspect while the agents work",
      });
      const foregroundApproval = () =>
        events.find(
          (event) => event.type === "request.opened" && event.turnId === foreground.turnId,
        )?.requestId;
      yield* until(() => foregroundApproval() !== undefined);
      yield* updateStatus(reviewer, "active");
      yield* until(() => childStatus(reviewer) === "active");
      const requestId = foregroundApproval();
      if (!requestId) throw new Error("Expected approval for the new foreground turn.");
      yield* adapter.respondToRequest(threadId, ApprovalRequestId.make(requestId), "accept");
      yield* until(() =>
        events.some(
          (event) => event.type === "turn.completed" && event.turnId === foreground.turnId,
        ),
      );
      yield* updateStatus(reviewer, "idle");
      yield* updateStatus(verifier, "stopped");
      yield* until(() => childStatus(reviewer) === "idle" && childStatus(verifier) === "stopped");
      assert.deepEqual(
        tasks()
          .filter((event) => event.type === "task.completed")
          .map((event) => [event.payload.taskId, event.payload.status]),
        [[verifier, "stopped"]],
      );
      assert.sameMembers(
        tasks()
          .filter((event) => event.type === "task.started")
          .map((event) => event.payload.taskId),
        [reviewer, verifier],
      );
      for (const event of tasks()) {
        assert.equal(event.threadId, threadId);
        assert.equal(event.providerInstanceId, instanceId);
        assert.equal(event.turnId, root.turnId);
        assert.equal(event.subagentRuntimeId, opened.subagentRuntimeId);
        assert.equal(event.payload.subagent?.runtimeId, opened.subagentRuntimeId);
        assert.equal(event.payload.subagent?.threadId, event.payload.taskId);
        assert.isUndefined(event.payload.subagent?.taskControl);
        assert.isUndefined(event.payload.subagent?.historyId);
        assert.isUndefined(event.payload.individualTaskControl);
      }
      // The last report now says every surviving child is idle. Wake one
      // directly in agy's database before the next scheduled roster read.
      yield* updateStatus(reviewer, "active");
      assert.equal(childStatus(reviewer), "idle");
      assert.isFalse(yield* adapter.reapIdleSession(threadId, opened.subagentRuntimeId));
      assert.isTrue(yield* adapter.hasSession(threadId));
      yield* until(() => childStatus(reviewer) === "active");
      yield* updateStatus(reviewer, "idle");
      yield* until(() => childStatus(reviewer) === "idle");
      assert.isTrue(yield* adapter.reapIdleSession(threadId, opened.subagentRuntimeId));
      const historyLength = tasks().length;
      yield* updateStatus(reviewer, "active");

      // The native conversation persists into a new runtime. Only a launch
      // observed by the new owner may register a current child there.
      const resumed = yield* adapter.startSession({ ...start, resumeCursor: opened.resumeCursor });
      const next = yield* adapter.sendTurn({ threadId, input: "Review in the resumed session" });
      yield* until(
        () =>
          events.some((event) => event.type === "turn.completed" && event.turnId === next.turnId) &&
          childStatus(release) === "active",
      );
      assert.notEqual(resumed.subagentRuntimeId, opened.subagentRuntimeId);
      assert.isFalse(yield* adapter.reapIdleSession(threadId, opened.subagentRuntimeId));
      // Hold a real native status read. The stopped status becomes available
      // after retirement and must never settle the historical child.
      const reading = Promise.withResolvers<void>();
      const releaseRead = Promise.withResolvers<void>();
      const read = GeminiRecords.readGeminiSubagentRecords;
      const heldRead = vi
        .spyOn(GeminiRecords, "readGeminiSubagentRecords")
        .mockImplementationOnce(async (input) => {
          reading.resolve();
          await releaseRead.promise;
          return read(input);
        });
      yield* Effect.gen(function* () {
        yield* Effect.promise(() => reading.promise);
        yield* updateStatus(release, "stopped");
        const closing = yield* adapter
          .stopSession(threadId)
          .pipe(Effect.forkScoped({ startImmediately: true }));
        assert.isFalse(yield* adapter.hasSession(threadId));
        releaseRead.resolve();
        yield* Fiber.join(closing);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            releaseRead.resolve();
            heldRead.mockRestore();
          }),
        ),
      );
      yield* until(() =>
        events.some(
          (event) =>
            event.type === "session.exited" &&
            event.subagentRuntimeId === resumed.subagentRuntimeId,
        ),
      );
      assert.deepEqual(
        tasks()
          .slice(historyLength)
          .map((event) => [
            event.type,
            event.payload.taskId,
            event.turnId,
            event.subagentRuntimeId,
          ]),
        [["task.started", release, next.turnId, resumed.subagentRuntimeId]],
      );
    }).pipe(Effect.provide(configLayer)),
);

it.live(
  "keeps an older Gemini runtime's spawn calls in the work log without reading native records",
  () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig;
      const { adapter, threadId, start } = yield* makeFixtureAdapter(
        {
          CAFE_GEMINI_FIXTURE_NATIVE_VERSION: "1.5.27",
          CAFE_GEMINI_FIXTURE_SUBAGENT_SESSION: "00000000-0000-4000-8000-000000000007",
        },
        path.join(config.stateDir, "private-gemini"),
      );
      const read = yield* Effect.acquireRelease(
        Effect.sync(() =>
          vi.spyOn(GeminiRecords, "readGeminiSubagentRecords").mockResolvedValue([]),
        ),
        (spy) => Effect.sync(() => void spy.mockRestore()),
      );
      const events: ProviderRuntimeEvent[] = [];
      const completed = yield* Deferred.make<void>();
      yield* Stream.runForEach(adapter.streamEvents, (event) => {
        events.push(event);
        return event.type === "turn.completed"
          ? Deferred.succeed(completed, undefined)
          : Effect.void;
      }).pipe(Effect.forkScoped({ startImmediately: true }));
      yield* adapter.startSession(start);
      yield* adapter.sendTurn({ threadId, input: "Delegate the review" });
      yield* Deferred.await(completed);
      assert.isTrue(
        events.some((event) => event.type === "item.completed" && event.itemId === "call_9"),
      );
      assert.isFalse(events.some((event) => event.type === "task.started"));
      yield* adapter.stopSession(threadId);
      assert.lengthOf(read.mock.calls, 0);
    }).pipe(Effect.provide(configLayer)),
);

it.live(
  "observes live Gemini workflow records across turn settlement and blocks idle reap until completion",
  () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig;
      const geminiDir = path.join(config.stateDir, "private-gemini");
      const sessionId = "00000000-0000-4000-8000-000000000021";
      const childA = "00000000-0000-4000-8000-000000000022";
      const childB = "00000000-0000-4000-8000-000000000023";
      yield* Effect.sync(() =>
        writeGeminiWorkflowFixture({
          geminiDir,
          sessionId,
          steps: [
            {
              stepIndex: 10,
              callId: "call_wf_1",
              stepStatus: 2,
              headerTitle: "Audit sections workflow",
              badgeText: "Running",
              blocks: [
                { kind: "markdown", text: "### Discovery" },
                { kind: "agent", childId: childA, label: "auditor", subtitle: "Running · self" },
              ],
            },
            {
              stepIndex: 11,
              callId: "call_wf_2",
              stepStatus: 2,
              headerTitle: "Pre-settle workflow",
              badgeText: "Running",
              blocks: [
                { kind: "markdown", text: "### Verify" },
                { kind: "agent", childId: childB, label: "verifier", subtitle: "Running · flash" },
              ],
            },
          ],
          summaries: [
            { childId: childA, status: "CASCADE_RUN_STATUS_RUNNING", agentName: "self" },
            { childId: childB, status: "CASCADE_RUN_STATUS_RUNNING", agentName: "flash" },
          ],
        }),
      );
      const { adapter, threadId, instanceId, start } = yield* makeFixtureAdapter(
        {
          CAFE_GEMINI_FIXTURE_NATIVE_VERSION: "1.5.28",
          CAFE_GEMINI_FIXTURE_WORKFLOW_SESSION: sessionId,
        },
        geminiDir,
      );
      const received = yield* Queue.unbounded<void>();
      const events: ProviderRuntimeEvent[] = [];
      yield* Stream.runForEach(adapter.streamEvents, (event) => {
        events.push(event);
        return Queue.offer(received, undefined);
      }).pipe(Effect.forkScoped({ startImmediately: true }));
      const until = (condition: () => boolean) =>
        Effect.gen(function* () {
          while (!condition()) yield* Queue.take(received);
        });
      const workflowsFor = (callId: string) =>
        events.filter(
          (
            event,
          ): event is Extract<
            ProviderRuntimeEvent,
            { readonly type: "task.started" | "task.progress" | "task.completed" }
          > =>
            (event.type === "task.started" ||
              event.type === "task.progress" ||
              event.type === "task.completed") &&
            event.payload.taskId === callId,
        );

      const opened = yield* adapter.startSession(start);
      if (!opened.subagentRuntimeId) throw new Error("Expected a Gemini runtime owner.");

      // Turn 1 starts call_wf_1 and settles immediately while call_wf_1 runs in background.
      const turn1 = yield* adapter.sendTurn({ threadId, input: "Launch background workflow" });
      yield* until(() => workflowsFor("call_wf_1").some((e) => e.type === "task.started"));
      const started1 = workflowsFor("call_wf_1")[0]!;
      assert.equal(started1.providerInstanceId, instanceId);
      assert.equal(started1.subagentRuntimeId, opened.subagentRuntimeId);
      assert.equal(started1.turnId, turn1.turnId);
      assert.equal(started1.payload.workflow?.source, "gemini-workflow-record");
      assert.equal(started1.payload.workflow?.name, "Audit sections");
      assert.deepEqual(started1.payload.workflow?.agents, [
        { index: 1, phaseIndex: 1, label: "auditor", model: "self", status: "running" },
      ]);
      assert.isFalse(yield* adapter.reapIdleSession(threadId, opened.subagentRuntimeId));

      // Progress update emitted when SQLite workflow snapshot advances.
      yield* Effect.sync(() => {
        upsertGeminiWorkflowFixtureSummary({
          geminiDir,
          summary: {
            childId: childA,
            status: "CASCADE_RUN_STATUS_IDLE",
            notFullyIdle: 0,
            agentName: "self",
          },
        });
        upsertGeminiWorkflowFixtureStep({
          geminiDir,
          sessionId,
          step: {
            stepIndex: 10,
            callId: "call_wf_1",
            stepStatus: 2,
            headerTitle: "Audit sections workflow",
            badgeText: "Running",
            blocks: [
              { kind: "markdown", text: "### Discovery" },
              { kind: "agent", childId: childA, label: "auditor", subtitle: "Done · self" },
            ],
          },
        });
      });
      yield* until(() => workflowsFor("call_wf_1").some((e) => e.type === "task.progress"));

      // Turn 2 opens call_wf_2 and waits on fixture-approval so workflow start publishes before settle.
      const turn2 = yield* adapter.sendTurn({ threadId, input: "Launch workflow before settle" });
      const turn2Approval = () =>
        events.find((e) => e.type === "request.opened" && e.turnId === turn2.turnId)?.requestId;
      yield* until(
        () =>
          turn2Approval() !== undefined &&
          workflowsFor("call_wf_2").some((e) => e.type === "task.started"),
      );
      yield* adapter.respondToRequest(threadId, ApprovalRequestId.make(turn2Approval()!), "accept");
      yield* until(() =>
        events.some((e) => e.type === "turn.completed" && e.turnId === turn2.turnId),
      );
      // Because call_wf_2 was already published before turn 2 settled, no detached tool fallback was emitted.
      assert.isFalse(
        events.some(
          (e) =>
            e.type === "item.updated" &&
            e.turnId === turn2.turnId &&
            e.itemId === "call_wf_2" &&
            (e.payload.data as Record<string, unknown> | undefined)?.geminiDetachedToolVersion ===
              1,
        ),
      );

      // Complete both workflows in SQLite and close both ACP tool calls.
      yield* Effect.sync(() => {
        upsertGeminiWorkflowFixtureStep({
          geminiDir,
          sessionId,
          step: { stepIndex: 10, callId: "call_wf_1", stepStatus: 3, badgeText: "Completed" },
        });
        upsertGeminiWorkflowFixtureStep({
          geminiDir,
          sessionId,
          step: { stepIndex: 11, callId: "call_wf_2", stepStatus: 3, badgeText: "Completed" },
        });
      });
      const turn3 = yield* adapter.sendTurn({ threadId, input: "Complete workflows" });
      yield* until(
        () =>
          events.some((e) => e.type === "turn.completed" && e.turnId === turn3.turnId) &&
          workflowsFor("call_wf_1").some((e) => e.type === "task.completed") &&
          workflowsFor("call_wf_2").some((e) => e.type === "task.completed"),
      );
      assert.isTrue(yield* adapter.reapIdleSession(threadId, opened.subagentRuntimeId));
      assert.isFalse(yield* adapter.hasSession(threadId));
    }).pipe(Effect.provide(configLayer)),
);

it.live("does not poll Gemini workflow records on runtimes older than 1.5.28", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const { adapter, threadId, start } = yield* makeFixtureAdapter(
      {
        CAFE_GEMINI_FIXTURE_NATIVE_VERSION: "1.5.27",
        CAFE_GEMINI_FIXTURE_WORKFLOW_SESSION: "00000000-0000-4000-8000-000000000024",
      },
      path.join(config.stateDir, "private-gemini"),
    );
    const read = yield* Effect.acquireRelease(
      Effect.sync(() =>
        vi.spyOn(GeminiWorkflowRecords, "readGeminiWorkflowRecords").mockResolvedValue([]),
      ),
      (spy) => Effect.sync(() => void spy.mockRestore()),
    );
    const events: ProviderRuntimeEvent[] = [];
    let completedTurns = 0;
    const turn1Completed = yield* Deferred.make<void>();
    const twoTurnsCompleted = yield* Deferred.make<void>();
    yield* Stream.runForEach(adapter.streamEvents, (event) =>
      Effect.gen(function* () {
        events.push(event);
        if (event.type === "turn.completed") {
          completedTurns += 1;
          if (completedTurns === 1) yield* Deferred.succeed(turn1Completed, undefined);
          if (completedTurns >= 2) yield* Deferred.succeed(twoTurnsCompleted, undefined);
        }
      }),
    ).pipe(Effect.forkScoped({ startImmediately: true }));
    yield* adapter.startSession(start);
    yield* adapter.sendTurn({ threadId, input: "Launch background workflow" });
    yield* Deferred.await(turn1Completed);
    yield* adapter.sendTurn({ threadId, input: "Complete workflows" });
    yield* Deferred.await(twoTurnsCompleted);
    yield* adapter.stopSession(threadId);
    assert.isTrue(
      events.some((event) => event.type === "item.completed" && event.itemId === "call_wf_1"),
    );
    assert.isFalse(events.some((event) => event.type === "task.started"));
    assert.lengthOf(read.mock.calls, 0);
  }).pipe(Effect.provide(configLayer)),
);

it.live(
  "handles native ACP form elicitation questions in bypass mode and routes custom and multi-select answers",
  () =>
    Effect.gen(function* () {
      const { adapter, threadId, start } = yield* makeFixtureAdapter();
      const requested =
        yield* Deferred.make<
          Extract<ProviderRuntimeEvent, { readonly type: "user-input.requested" }>
        >();
      const resolved =
        yield* Deferred.make<
          Extract<ProviderRuntimeEvent, { readonly type: "user-input.resolved" }>
        >();
      const completed = yield* Deferred.make<void>();
      const deltas: string[] = [];

      yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.gen(function* () {
          if (event.type === "user-input.requested") {
            yield* Deferred.succeed(requested, event);
          }
          if (event.type === "user-input.resolved") {
            yield* Deferred.succeed(resolved, event);
          }
          if (event.type === "content.delta") {
            deltas.push(event.payload.delta);
          }
          if (event.type === "turn.completed" && event.payload.state === "completed") {
            yield* Deferred.succeed(completed, undefined);
          }
        }),
      ).pipe(Effect.forkScoped({ startImmediately: true }));

      yield* adapter.startSession({ ...start, interactionMode: "gemini-bypass" });
      yield* adapter.sendTurn({
        threadId,
        input: "Ask structured questions",
        interactionMode: "gemini-bypass",
      });

      const promptEvent = yield* Deferred.await(requested);
      assert.isDefined(promptEvent.requestId);
      assert.equal(promptEvent.payload.supportsUnanswered, true);
      assert.deepEqual(promptEvent.payload.questions, [
        {
          id: "q1",
          header: "Question",
          question: "Color?",
          multiSelect: false,
          options: [
            { label: "Red", description: "Red" },
            { label: "Blue", description: "Blue" },
          ],
        },
        {
          id: "q2",
          header: "Question",
          question: "Fruits?",
          multiSelect: true,
          options: [
            { label: "Apple", description: "Apple" },
            { label: "Banana", description: "Banana" },
            { label: "Pear", description: "Pear" },
          ],
        },
      ]);

      const requestId = ApprovalRequestId.make(promptEvent.requestId!);
      // An incomplete response must fail without consuming the pending question.
      yield* adapter.respondToUserInput(threadId, requestId, { q1: "Red" }).pipe(Effect.flip);
      yield* adapter.respondToUserInput(threadId, requestId, {
        q1: "Purple",
        q2: ["Apple", "Pear"],
      });

      const resolvedEvent = yield* Deferred.await(resolved);
      assert.deepEqual(resolvedEvent.payload, {
        answers: {
          q1: "Purple",
          q2: ["Apple", "Pear"],
        },
      });
      yield* Deferred.await(completed);
      assert.deepEqual(deltas, ["Received Purple and Apple, Pear."]);
      yield* adapter.stopSession(threadId);
    }).pipe(Effect.provide(configLayer)),
);

it.live(
  "replaces an idle Gemini session in a new workspace while rejecting busy moves and stale cursors",
  () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig;
      const movedCwd = path.join(config.stateDir, "moved-gemini-workspace");
      yield* Effect.promise(() => mkdir(movedCwd, { recursive: true }));
      const { adapter, threadId, modelSelection, start } = yield* makeFixtureAdapter();

      const approval = yield* Deferred.make<ApprovalRequestId>();
      const firstCompleted = yield* Deferred.make<void>();
      const movedCompleted = yield* Deferred.make<void>();
      let completedCount = 0;
      const startedEvents: unknown[] = [];
      yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.gen(function* () {
          if (event.type === "session.started") {
            startedEvents.push(event.payload.resume);
          }
          if (event.type === "request.opened" && event.requestId) {
            yield* Deferred.succeed(approval, ApprovalRequestId.make(event.requestId));
          }
          if (event.type === "turn.completed" && event.payload.state === "completed") {
            completedCount += 1;
            if (completedCount === 1) {
              yield* Deferred.succeed(firstCompleted, undefined);
            } else if (completedCount === 2) {
              yield* Deferred.succeed(movedCompleted, undefined);
            }
          }
        }),
      ).pipe(Effect.forkScoped({ startImmediately: true }));

      const opened = yield* adapter.startSession(start);
      assert.equal(opened.cwd, start.cwd);
      assert.isDefined(opened.resumeCursor);

      // Mismatched workspace cursor must still fail closed.
      const cursorMismatch = yield* adapter
        .startSession({
          ...start,
          cwd: movedCwd,
          resumeCursor: opened.resumeCursor,
        })
        .pipe(Effect.flip);
      assert.equal(cursorMismatch._tag, "ProviderAdapterValidationError");
      if (cursorMismatch._tag === "ProviderAdapterValidationError") {
        assert.equal(
          cursorMismatch.issue,
          "The Gemini resume cursor belongs to another chat or workspace.",
        );
      }

      // Same-workspace duplicate open with unchanged permissions must still fail.
      const sameWorkspace = yield* adapter.startSession(start).pipe(Effect.flip);
      assert.equal(sameWorkspace._tag, "ProviderAdapterValidationError");
      if (sameWorkspace._tag === "ProviderAdapterValidationError") {
        assert.equal(sameWorkspace.issue, "This chat already owns a Gemini session.");
      }

      // Active turn in the old workspace blocks workspace replacement until idle.
      yield* adapter.sendTurn({ threadId, input: "Hello Gemini", modelSelection });
      const requestId = yield* Deferred.await(approval);
      const busyReplace = yield* adapter
        .startSession({ ...start, cwd: movedCwd })
        .pipe(Effect.flip);
      assert.equal(busyReplace._tag, "ProviderAdapterValidationError");
      if (busyReplace._tag === "ProviderAdapterValidationError") {
        assert.equal(busyReplace.issue, "Gemini workspace can change only while the chat is idle.");
      }

      yield* adapter.respondToRequest(threadId, requestId, "accept");
      yield* Deferred.await(firstCompleted);

      // Once idle, a fresh start (no resume cursor) replaces the old session in the new cwd.
      const moved = yield* adapter.startSession({ ...start, cwd: movedCwd });
      assert.equal(moved.cwd, movedCwd);
      assert.notEqual(moved.subagentRuntimeId, opened.subagentRuntimeId);
      assert.deepInclude(moved.resumeCursor as Record<string, unknown>, { cwd: movedCwd });
      assert.deepEqual(startedEvents, [{ resumed: false }, { resumed: false }]);

      const movedApproval = yield* Deferred.make<ApprovalRequestId>();
      yield* Stream.runForEach(adapter.streamEvents, (event) =>
        event.type === "request.opened" && event.requestId
          ? Deferred.succeed(movedApproval, ApprovalRequestId.make(event.requestId))
          : Effect.void,
      ).pipe(Effect.forkScoped({ startImmediately: true }));
      yield* adapter.sendTurn({ threadId, input: "Hello Gemini", modelSelection });
      yield* adapter.respondToRequest(threadId, yield* Deferred.await(movedApproval), "accept");
      yield* Deferred.await(movedCompleted);
      yield* adapter.stopSession(threadId);
    }).pipe(Effect.provide(configLayer)),
);

it.live(
  "accepts chat-owned images up to 10 MiB over ACP and classifies oversized or unsupported images",
  () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig;
      const writeChatImage = async (
        threadId: ThreadId,
        name: string,
        mimeType: string,
        bytes: Buffer,
      ): Promise<ChatAttachment> => {
        const attachment: ChatAttachment = {
          type: "image",
          id: createAttachmentId(threadId)!,
          name,
          mimeType,
          sizeBytes: bytes.byteLength,
        };
        const filePath = resolveAttachmentPath({
          attachmentsDir: config.attachmentsDir,
          attachment,
        })!;
        await mkdir(path.dirname(filePath), { recursive: true });
        await writeFile(filePath, bytes);
        return attachment;
      };

      // 1. Session without image promptCapabilities refuses images with typed category.
      const textOnly = yield* makeFixtureAdapter({
        CAFE_GEMINI_FIXTURE_ECHO_PROMPT: "true",
      });
      const smallPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
      const smallAttachment = yield* Effect.promise(() =>
        writeChatImage(textOnly.threadId, "small.png", "image/png", smallPng),
      );
      yield* textOnly.adapter.startSession(textOnly.start);
      const unsupportedSession = yield* textOnly.adapter
        .sendTurn({ threadId: textOnly.threadId, attachments: [smallAttachment] })
        .pipe(Effect.flip);
      assert.equal(unsupportedSession._tag, "ProviderAdapterValidationError");
      if (unsupportedSession._tag === "ProviderAdapterValidationError") {
        assert.equal(unsupportedSession.startupFailureCategory, "image-attachments-unsupported");
      }
      yield* textOnly.adapter.stopSession(textOnly.threadId);

      // 2. Session advertising image support accepts >5 MiB images up to 10 MiB over real stdio.
      const multimodal = yield* makeFixtureAdapter({
        CAFE_GEMINI_FIXTURE_ECHO_PROMPT: "true",
        CAFE_GEMINI_FIXTURE_SUPPORTS_IMAGES: "true",
      });
      const overFiveMibBytes = Buffer.alloc(5 * 1024 * 1024 + 64, 0x41);
      overFiveMibBytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
      const overFiveMibAttachment = yield* Effect.promise(() =>
        writeChatImage(multimodal.threadId, "retina.png", "image/png", overFiveMibBytes),
      );
      const completed = yield* Deferred.make<void>();
      const replies: string[] = [];
      yield* Stream.runForEach(multimodal.adapter.streamEvents, (event) =>
        Effect.gen(function* () {
          if (event.type === "content.delta") replies.push(event.payload.delta);
          if (event.type === "turn.completed" && event.payload.state === "completed") {
            yield* Deferred.succeed(completed, undefined);
          }
        }),
      ).pipe(Effect.forkScoped({ startImmediately: true }));

      yield* multimodal.adapter.startSession(multimodal.start);
      yield* multimodal.adapter.sendTurn({
        threadId: multimodal.threadId,
        input: "Analyze screenshot",
        attachments: [overFiveMibAttachment],
      });
      yield* Deferred.await(completed);
      const echoed = decodeJsonText(replies.join("")) as Array<{
        type: string;
        mimeType?: string;
        data?: string;
      }>;
      assert.lengthOf(echoed, 2);
      assert.equal(echoed[1]?.type, "image");
      assert.equal(echoed[1]?.mimeType, "image/png");
      assert.isTrue(Buffer.from(echoed[1]?.data ?? "", "base64").equals(overFiveMibBytes));

      // 3. Reject unsupported GIF format.
      const gifAttachment: ChatAttachment = {
        type: "image",
        id: createAttachmentId(multimodal.threadId)!,
        name: "anim.gif",
        mimeType: "image/gif",
        sizeBytes: 128,
      };
      const badFormat = yield* multimodal.adapter
        .sendTurn({ threadId: multimodal.threadId, attachments: [gifAttachment] })
        .pipe(Effect.flip);
      assert.equal(badFormat._tag, "ProviderAdapterValidationError");
      if (badFormat._tag === "ProviderAdapterValidationError") {
        assert.equal(badFormat.startupFailureCategory, "image-attachment-unsupported-format");
      }

      // 4. Reject >10 MiB single image.
      const overSingleLimit: ChatAttachment = {
        type: "image",
        id: createAttachmentId(multimodal.threadId)!,
        name: "huge.png",
        mimeType: "image/png",
        sizeBytes: 10 * 1024 * 1024 + 1,
      };
      const tooLarge = yield* multimodal.adapter
        .sendTurn({ threadId: multimodal.threadId, attachments: [overSingleLimit] })
        .pipe(Effect.flip);
      assert.equal(tooLarge._tag, "ProviderAdapterValidationError");
      if (tooLarge._tag === "ProviderAdapterValidationError") {
        assert.equal(tooLarge.startupFailureCategory, "image-attachment-too-large");
      }

      // 5. Reject >20 MiB combined images.
      const sevenMib = (name: string): ChatAttachment => ({
        type: "image",
        id: createAttachmentId(multimodal.threadId)!,
        name,
        mimeType: "image/png",
        sizeBytes: 7 * 1024 * 1024,
      });
      const totalTooLarge = yield* multimodal.adapter
        .sendTurn({
          threadId: multimodal.threadId,
          attachments: [sevenMib("a.png"), sevenMib("b.png"), sevenMib("c.png")],
        })
        .pipe(Effect.flip);
      assert.equal(totalTooLarge._tag, "ProviderAdapterValidationError");
      if (totalTooLarge._tag === "ProviderAdapterValidationError") {
        assert.equal(totalTooLarge.startupFailureCategory, "image-attachments-total-too-large");
      }

      yield* multimodal.adapter.stopSession(multimodal.threadId);
    }).pipe(Effect.provide(configLayer)),
);

it.live("stops all active and idle sessions on stopAll and remains resumable afterward", () =>
  Effect.gen(function* () {
    const { adapter, threadId, modelSelection, start } = yield* makeFixtureAdapter();
    const idleThreadId = ThreadId.make("gemini-idle-thread");

    const approvalOpened = yield* Deferred.make<void>();
    const events: ProviderRuntimeEvent[] = [];
    yield* Stream.runForEach(adapter.streamEvents, (event) =>
      Effect.gen(function* () {
        events.push(event);
        if (event.type === "request.opened" && event.threadId === threadId) {
          yield* Deferred.succeed(approvalOpened, undefined);
        }
      }),
    ).pipe(Effect.forkScoped({ startImmediately: true }));

    const opened = yield* adapter.startSession(start);
    yield* adapter.startSession({ ...start, threadId: idleThreadId });
    assert.lengthOf(yield* adapter.listSessions(), 2);

    const activeTurn = yield* adapter.sendTurn({
      threadId,
      input: "Hello Gemini",
      modelSelection,
    });
    yield* Deferred.await(approvalOpened);

    yield* adapter.stopAll();
    assert.deepEqual(yield* adapter.listSessions(), []);
    assert.isFalse(yield* adapter.hasSession(threadId));
    assert.isFalse(yield* adapter.hasSession(idleThreadId));

    yield* Effect.gen(function* () {
      while (
        !(
          events.some(
            (event) =>
              event.type === "request.resolved" &&
              event.threadId === threadId &&
              event.payload.decision === "cancel",
          ) &&
          events.some(
            (event) =>
              event.type === "turn.completed" &&
              event.threadId === threadId &&
              event.turnId === activeTurn.turnId &&
              event.payload.state === "cancelled",
          ) &&
          events.some(
            (event) =>
              event.type === "session.exited" &&
              event.threadId === threadId &&
              event.payload.exitKind === "graceful",
          ) &&
          events.some(
            (event) =>
              event.type === "session.exited" &&
              event.threadId === idleThreadId &&
              event.payload.exitKind === "graceful",
          )
        )
      ) {
        yield* Effect.sleep("20 millis");
      }
    }).pipe(Effect.timeout("5 seconds"));

    const resumed = yield* adapter.startSession({
      ...start,
      resumeCursor: opened.resumeCursor,
    });
    assert.equal(resumed.threadId, threadId);
    assert.isTrue(yield* adapter.hasSession(threadId));

    yield* adapter.sendTurn({ threadId, input: "Continue" });
    yield* Effect.gen(function* () {
      while (
        !events.some(
          (event) =>
            event.type === "content.delta" &&
            event.threadId === threadId &&
            event.payload.delta === "Resumed foreground turn is running.",
        )
      ) {
        yield* Effect.sleep("20 millis");
      }
    }).pipe(Effect.timeout("5 seconds"));

    yield* adapter.stopSession(threadId);
  }).pipe(Effect.provide(configLayer)),
);

it.live(
  "delivers a fresh Cafe Secrets runner on Gemini open and resume and cleans up on stop or failure",
  () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig;
      const secretId = "0123456789abcdef0123456789abcdef";
      const reference = cafeSecretReference(secretId);
      const { adapter, threadId, modelSelection, start } = yield* makeFixtureAdapter({
        CAFE_GEMINI_FIXTURE_SUPPORTS_SYSTEM_PROMPT_APPEND: "true",
        CAFE_GEMINI_FIXTURE_ECHO_SYSTEM_PROMPT_APPEND: "true",
      });

      const deltas: string[] = [];
      let completed = yield* Deferred.make<void>();
      yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.gen(function* () {
          if (event.type === "content.delta") deltas.push(event.payload.delta);
          if (event.type === "turn.completed") yield* Deferred.succeed(completed, undefined);
        }),
      ).pipe(Effect.forkScoped({ startImmediately: true }));

      const opened = yield* adapter.startSession(start);
      yield* adapter.sendTurn({ threadId, input: `Use ${reference}`, modelSelection });
      yield* Deferred.await(completed);

      const firstEcho = decodeJsonText(deltas.join("")) as {
        readonly systemPromptAppend: string | null;
        readonly prompt: ReadonlyArray<{ readonly text?: string }>;
      };
      const firstRunner = inspectSecretRunnerInstructions(
        firstEcho.systemPromptAppend ?? undefined,
      );
      assert.equal(firstRunner.withoutRunner, buildCafeInstructions({ cwd: start.cwd }));
      assert.deepEqual(
        yield* Effect.promise(() => readSecretRunnerConnection(firstRunner.connectionPath)),
        { version: 1, threadId, secretsDir: path.resolve(config.secretsDir) },
      );
      assert.equal(firstEcho.prompt[0]?.text, `Use ${reference}`);

      yield* adapter.stopSession(threadId);
      assert.isFalse(existsSync(firstRunner.connectionPath));

      deltas.length = 0;
      completed = yield* Deferred.make<void>();
      yield* adapter.startSession({ ...start, resumeCursor: opened.resumeCursor });
      yield* adapter.sendTurn({ threadId, input: `Resumed ${reference}`, modelSelection });
      yield* Deferred.await(completed);

      const secondEcho = decodeJsonText(deltas.join("")) as {
        readonly systemPromptAppend: string | null;
        readonly prompt: ReadonlyArray<{ readonly text?: string }>;
      };
      const secondRunner = inspectSecretRunnerInstructions(
        secondEcho.systemPromptAppend ?? undefined,
      );
      assert.equal(secondRunner.withoutRunner, buildCafeInstructions({ cwd: start.cwd }));
      assert.notEqual(secondRunner.connectionPath, firstRunner.connectionPath);
      assert.deepEqual(
        yield* Effect.promise(() => readSecretRunnerConnection(secondRunner.connectionPath)),
        { version: 1, threadId, secretsDir: path.resolve(config.secretsDir) },
      );

      yield* adapter.stopSession(threadId);
      assert.isFalse(existsSync(secondRunner.connectionPath));

      // A failed startSession must also clean up its acquired runner connection file.
      const capturedPaths: string[] = [];
      const realMakeSecretRunner = SecretSession.makeSecretRunnerSession;
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          vi.spyOn(SecretSession, "makeSecretRunnerSession").mockImplementation(async (input) => {
            const session = await realMakeSecretRunner(input);
            capturedPaths.push(session.connectionPath);
            return session;
          }),
        ),
        (spy) => Effect.sync(() => void spy.mockRestore()),
      );
      const failing = yield* makeFixtureAdapter({
        CAFE_GEMINI_FIXTURE_SUPPORTS_SYSTEM_PROMPT_APPEND: "true",
        CAFE_GEMINI_FIXTURE_CATALOG_ERROR_CODE: "-32000",
      });
      yield* failing.adapter.startSession(failing.start).pipe(Effect.flip);
      assert.lengthOf(capturedPaths, 1);
      assert.isFalse(existsSync(capturedPaths[0]!));
    }).pipe(Effect.provide(configLayer)),
);

it.live(
  "routes prepared Cafe Secret references through Gemini elicitation answers when supported",
  () =>
    Effect.gen(function* () {
      const reference = cafeSecretReference("0123456789abcdef0123456789abcdef");
      const { adapter, threadId, start } = yield* makeFixtureAdapter({
        CAFE_GEMINI_FIXTURE_SUPPORTS_SYSTEM_PROMPT_APPEND: "true",
        CAFE_GEMINI_FIXTURE_QUESTION_EXPECTED_Q1_OTHER: reference,
      });
      const requested =
        yield* Deferred.make<
          Extract<ProviderRuntimeEvent, { readonly type: "user-input.requested" }>
        >();
      const completed = yield* Deferred.make<void>();
      const deltas: string[] = [];
      yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.gen(function* () {
          if (event.type === "user-input.requested") yield* Deferred.succeed(requested, event);
          if (event.type === "content.delta") deltas.push(event.payload.delta);
          if (event.type === "turn.completed") yield* Deferred.succeed(completed, undefined);
        }),
      ).pipe(Effect.forkScoped({ startImmediately: true }));

      yield* adapter.startSession({ ...start, interactionMode: "gemini-bypass" });
      yield* adapter.sendTurn({
        threadId,
        input: "Ask structured questions",
        interactionMode: "gemini-bypass",
      });
      const promptEvent = yield* Deferred.await(requested);
      const requestId = ApprovalRequestId.make(promptEvent.requestId!);
      const rawRejected = yield* adapter
        .respondToUserInput(threadId, requestId, {
          q1: "[sec:raw-must-not-pass]",
          q2: ["Apple", "Pear"],
        })
        .pipe(Effect.flip);
      assert.include(rawRejected.message, "prepared");
      yield* adapter.respondToUserInput(threadId, requestId, {
        q1: reference,
        q2: ["Apple", "Pear"],
      });
      yield* Deferred.await(completed);
      assert.deepEqual(deltas, [`Received ${reference} and Apple, Pear.`]);
      yield* adapter.stopSession(threadId);
    }).pipe(Effect.provide(configLayer)),
);

it.live(
  "disposes unused runner immediately on older Gemini CLI without systemPrompt.append and blocks secrets while keeping ordinary turns working",
  () =>
    Effect.gen(function* () {
      const reference = cafeSecretReference("0123456789abcdef0123456789abcdef");
      const capturedPaths: string[] = [];
      const realMakeSecretRunner = SecretSession.makeSecretRunnerSession;
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          vi.spyOn(SecretSession, "makeSecretRunnerSession").mockImplementation(async (input) => {
            const session = await realMakeSecretRunner(input);
            capturedPaths.push(session.connectionPath);
            return session;
          }),
        ),
        (spy) => Effect.sync(() => void spy.mockRestore()),
      );
      const { adapter, threadId, modelSelection, start } = yield* makeFixtureAdapter();

      const initialOutput = yield* Deferred.make<void>();
      const requested =
        yield* Deferred.make<
          Extract<ProviderRuntimeEvent, { readonly type: "user-input.requested" }>
        >();
      const completed = yield* Deferred.make<void>();
      yield* Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.gen(function* () {
          if (
            event.type === "content.delta" &&
            event.payload.delta === "Initial foreground output."
          ) {
            yield* Deferred.succeed(initialOutput, undefined);
          }
          if (event.type === "user-input.requested") yield* Deferred.succeed(requested, event);
          if (event.type === "turn.completed") yield* Deferred.succeed(completed, undefined);
        }),
      ).pipe(Effect.forkScoped({ startImmediately: true }));

      yield* adapter.startSession(start);
      assert.lengthOf(capturedPaths, 1);
      assert.isFalse(existsSync(capturedPaths[0]!));

      const rawTurnError = yield* adapter
        .sendTurn({ threadId, input: "[sec:raw-secret]", modelSelection })
        .pipe(Effect.flip);
      assert.include(rawTurnError.message, "prepared");
      const refTurnError = yield* adapter
        .sendTurn({ threadId, input: `Use ${reference}`, modelSelection })
        .pipe(Effect.flip);
      assert.include(refTurnError.message, "does not support Cafe Secrets");

      const active = yield* adapter.sendTurn({
        threadId,
        input: "Start the steering fixture",
        modelSelection,
      });
      yield* Deferred.await(initialOutput);
      const rawSteerError = yield* adapter
        .steerTurn({
          threadId,
          expectedTurnId: active.turnId,
          input: "[sec:raw-steer]",
        })
        .pipe(Effect.flip);
      assert.include(rawSteerError.message, "prepared");
      const refSteerError = yield* adapter
        .steerTurn({
          threadId,
          expectedTurnId: active.turnId,
          input: `Steer ${reference}`,
        })
        .pipe(Effect.flip);
      assert.include(refSteerError.message, "does not support Cafe Secrets");
      yield* adapter.stopSession(threadId);

      // Also verify respondToUserInput rejects references on an older CLI.
      yield* adapter.startSession({ ...start, interactionMode: "gemini-bypass" });
      yield* adapter.sendTurn({
        threadId,
        input: "Ask structured questions",
        interactionMode: "gemini-bypass",
      });
      const promptEvent = yield* Deferred.await(requested);
      const requestId = ApprovalRequestId.make(promptEvent.requestId!);
      const refQuestionError = yield* adapter
        .respondToUserInput(threadId, requestId, {
          q1: reference,
          q2: ["Apple", "Pear"],
        })
        .pipe(Effect.flip);
      assert.include(refQuestionError.message, "does not support Cafe Secrets");
      yield* adapter.respondToUserInput(threadId, requestId, {
        q1: "Purple",
        q2: ["Apple", "Pear"],
      });
      yield* Deferred.await(completed);
      yield* adapter.stopSession(threadId);
    }).pipe(Effect.provide(configLayer)),
);

it.live(
  "routes Gemini question skip, dismiss, and unsupported-plan refusal through ProviderService.respondToUserInput",
  () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fixtureSpawner = ChildProcessSpawner.make((command) => {
        if (command._tag !== "StandardCommand" || command.command !== process.execPath) {
          return spawner.spawn(command);
        }
        return spawner.spawn(
          ChildProcess.make(process.execPath, [fixtureFile, ...command.args], {
            ...command.options,
            env: {
              ...command.options.env,
              CAFE_GEMINI_FIXTURE_NATIVE_VERSION: "1.5.16",
            },
          }),
        );
      });
      const instanceId = ProviderInstanceId.make("gemini");
      const driverKind = ProviderDriverKind.make("gemini");
      const threadId = ThreadId.make("gemini-unanswered-service-thread");
      const modelSelection = {
        instanceId,
        model: "gemini-4-neon",
        options: [{ id: "reasoningEffort", value: "low" }],
      };
      const adapter = yield* makeGeminiAdapter(
        decodeGeminiSettings({ enabled: true, binaryPath: process.execPath }),
        { instanceId },
      ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fixtureSpawner));

      const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
        Layer.provide(SqlitePersistenceTest),
      );
      const directoryLayer = ProviderSessionDirectoryLive.pipe(
        Layer.provide(runtimeRepositoryLayer),
      );
      const providerLayer = makeProviderServiceLive().pipe(
        Layer.provide(
          Layer.succeed(
            ProviderAdapterRegistry,
            makeAdapterRegistryMock({ [driverKind]: adapter }),
          ),
        ),
        Layer.provideMerge(directoryLayer),
        Layer.provide(ServerSettingsService.layerTest()),
        Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
      );

      yield* Effect.gen(function* () {
        const provider = yield* ProviderService;
        const requested =
          yield* Queue.unbounded<Extract<ProviderRuntimeEvent, { type: "user-input.requested" }>>();
        const resolved =
          yield* Queue.unbounded<Extract<ProviderRuntimeEvent, { type: "user-input.resolved" }>>();
        const deltas = yield* Queue.unbounded<string>();
        const completed = yield* Queue.unbounded<void>();
        yield* Stream.runForEach(provider.streamEvents, (event) =>
          Effect.gen(function* () {
            if (event.type === "user-input.requested") yield* Queue.offer(requested, event);
            if (event.type === "user-input.resolved") yield* Queue.offer(resolved, event);
            if (event.type === "content.delta") yield* Queue.offer(deltas, event.payload.delta);
            if (event.type === "turn.completed" && event.payload.state === "completed") {
              yield* Queue.offer(completed, undefined);
            }
          }),
        ).pipe(Effect.forkScoped({ startImmediately: true }));

        yield* provider.startSession(threadId, {
          threadId,
          provider: driverKind,
          providerInstanceId: instanceId,
          cwd: config.cwd,
          runtimeMode: "full-access",
          modelSelection,
        });

        // 1. Skip one question while answering the other on a capable plan.
        yield* provider.sendTurn({
          threadId,
          input: "Ask optional questions (echo)",
          modelSelection,
        });
        const skipPrompt = yield* Queue.take(requested);
        assert.equal(skipPrompt.payload.supportsUnanswered, true);
        yield* provider.respondToUserInput({
          threadId,
          requestId: ApprovalRequestId.make(skipPrompt.requestId!),
          answers: { q1: "Red" },
          unanswered: { q2: "skipped" },
        });
        const skipResolved = yield* Queue.take(resolved);
        assert.deepEqual(skipResolved.payload, {
          answers: { q1: "Red" },
          unanswered: { q2: "skipped" },
        });
        const skipWire = decodeJsonText(yield* Queue.take(deltas));
        assert.deepEqual(skipWire, { action: "accept", content: { q1: "1" } });
        yield* Queue.take(completed);

        // 2. Dismiss all questions on a capable plan -> ACP decline.
        yield* provider.sendTurn({
          threadId,
          input: "Ask optional questions (echo)",
          modelSelection,
        });
        const dismissPrompt = yield* Queue.take(requested);
        assert.equal(dismissPrompt.payload.supportsUnanswered, true);
        yield* provider.respondToUserInput({
          threadId,
          requestId: ApprovalRequestId.make(dismissPrompt.requestId!),
          answers: {},
          unanswered: { q1: "dismissed", q2: "dismissed" },
        });
        const dismissResolved = yield* Queue.take(resolved);
        assert.deepEqual(dismissResolved.payload, {
          answers: {},
          unanswered: { q1: "dismissed", q2: "dismissed" },
        });
        const dismissWire = decodeJsonText(yield* Queue.take(deltas));
        assert.deepEqual(dismissWire, { action: "decline" });
        yield* Queue.take(completed);

        // 3. Refuse unanswered on a plan with required fields before anything reaches the native peer.
        yield* provider.sendTurn({
          threadId,
          input: "Ask required questions (echo)",
          modelSelection,
        });
        const requiredPrompt = yield* Queue.take(requested);
        assert.isUndefined(requiredPrompt.payload.supportsUnanswered);
        const requiredRequestId = ApprovalRequestId.make(requiredPrompt.requestId!);
        const refusedSkip = yield* provider
          .respondToUserInput({
            threadId,
            requestId: requiredRequestId,
            answers: { q1: "Red" },
            unanswered: { q2: "skipped" },
          })
          .pipe(Effect.flip);
        assert.equal(refusedSkip._tag, "ProviderAdapterValidationError");
        if (refusedSkip._tag === "ProviderAdapterValidationError") {
          assert.equal(
            refusedSkip.issue,
            "The response does not match the pending Gemini question.",
          );
        }
        const refusedDismiss = yield* provider
          .respondToUserInput({
            threadId,
            requestId: requiredRequestId,
            answers: {},
            unanswered: { q1: "dismissed", q2: "dismissed" },
          })
          .pipe(Effect.flip);
        assert.equal(refusedDismiss._tag, "ProviderAdapterValidationError");

        // Nothing reached the native peer and the pending question can still be answered normally.
        assert.equal(yield* Queue.size(resolved), 0);
        assert.equal(yield* Queue.size(deltas), 0);
        yield* provider.respondToUserInput({
          threadId,
          requestId: requiredRequestId,
          answers: { q1: "Red", q2: ["Apple"] },
        });
        const answeredResolved = yield* Queue.take(resolved);
        assert.deepEqual(answeredResolved.payload, {
          answers: { q1: "Red", q2: ["Apple"] },
        });
        const answeredWire = decodeJsonText(yield* Queue.take(deltas));
        assert.deepEqual(answeredWire, {
          action: "accept",
          content: { q1: "1", q2: ["1"] },
        });
        yield* Queue.take(completed);

        yield* provider.stopSession({ threadId });
      }).pipe(Effect.provide(providerLayer));
    }).pipe(Effect.provide(configLayer)),
);
