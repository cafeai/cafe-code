import * as ProviderJsonSchema from "effect/Schema";
// @effect-diagnostics nodeBuiltinImport:off
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type {
  ProviderApprovalDecision,
  ProviderUserInputUnanswered,
  ProviderRuntimeEvent,
  ProviderSendTurnInput,
  ProviderSession,
  ProviderSessionForkInput,
  ProviderSessionForkResult,
  ProviderSteerTurnInput,
  ProviderTurnSteerResult,
  ProviderTurnStartResult,
  ProviderTaskControlInput,
  ProviderTaskControlResult,
  ServerProviderModel,
  ServerSettingsError,
} from "@cafecode/contracts";
import {
  ApprovalRequestId,
  ClaudeSettings,
  CommandId,
  EventId,
  GeminiSettings,
  MessageId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionStartInput,
  RuntimeRequestId,
  SubagentRuntimeId,
  ThreadId,
  TurnId,
} from "@cafecode/contracts";
import { createModelSelection } from "@cafecode/shared/model";
import { CodexAppServerIncomingMessageTooLargeError } from "effect-codex-app-server/errors";
import { it, assert, vi } from "@effect/vitest";
import { beforeEach } from "vitest";

import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";

import {
  ProviderAdapterProcessError,
  ProviderAdapterRequestError,
  ProviderAdapterRewindOutcomeUnknownError,
  ProviderAdapterValidationError,
  ProviderAdapterSessionNotFoundError,
  ProviderUnsupportedError,
  ProviderValidationError,
  makeProviderSubagentDetailReadError,
  type ProviderAdapterError,
} from "../Errors.ts";
import type { ProviderAdapterShape, ProviderSubagentDetail } from "../Services/ProviderAdapter.ts";
import {
  ProviderAdapterRegistry,
  type ProviderAdapterRegistryShape,
} from "../Services/ProviderAdapterRegistry.ts";
import { ProviderService } from "../Services/ProviderService.ts";
import { ProviderSessionDirectory } from "../Services/ProviderSessionDirectory.ts";
import { makeProviderServiceLive } from "./ProviderService.ts";
import { NoOpProviderEventLoggers, ProviderEventLoggers } from "./ProviderEventLoggers.ts";
import { ProviderSessionDirectoryLive } from "./ProviderSessionDirectory.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderSessionRuntimeRepositoryLive } from "../../persistence/Layers/ProviderSessionRuntime.ts";
import type { ProviderSessionRuntimeRepositoryError } from "../../persistence/Errors.ts";
import { ProviderSessionRuntimeRepository } from "../../persistence/Services/ProviderSessionRuntime.ts";
import { SqlitePersistenceTest } from "../../persistence/Sqlite.test.fixture.ts";
import { makeSqlitePersistenceLive } from "../../persistence/Layers/Sqlite.ts";
import { ServerConfig } from "../../config.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { makeAdapterRegistryMock } from "../testUtils/providerAdapterRegistryMock.ts";
import { makeClaudeAdapter, type ClaudeAdapterLiveOptions } from "./ClaudeAdapter.ts";
import { makeGeminiAdapter } from "./GeminiAdapter.ts";
import { geminiPrivateHomeScope } from "../acp/GeminiAcpRuntime.ts";
import {
  PROVIDER_CONTINUATION_KEY_REVISION,
  readPersistedBindingContinuationKey,
} from "../providerContinuation.ts";
import { normalizeClaudeSubagentHistoryRoot } from "../claudeSubagentHistoryRoot.ts";
import { PROVIDER_RUNTIME_OWNER_HEARTBEAT_INTERVAL_MS } from "../providerRuntimeOwnerEvidence.ts";

const decodeProviderJsonString = ProviderJsonSchema.decodeUnknownSync(
  ProviderJsonSchema.fromJsonString(
    ProviderJsonSchema.Record(ProviderJsonSchema.String, ProviderJsonSchema.Unknown),
  ),
);
const encodeProviderJsonString = ProviderJsonSchema.encodeUnknownSync(
  ProviderJsonSchema.fromJsonString(ProviderJsonSchema.Unknown),
);

const defaultServerSettingsLayer = ServerSettingsService.layerTest();

const asRequestId = (value: string): ApprovalRequestId => ApprovalRequestId.make(value);
const asEventId = (value: string): EventId => EventId.make(value);
const asThreadId = (value: string): ThreadId => ThreadId.make(value);
const asTurnId = (value: string): TurnId => TurnId.make(value);
const codexInstanceId = ProviderInstanceId.make("codex");
const claudeAgentInstanceId = ProviderInstanceId.make("claudeAgent");
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const CLAUDE_AGENT_DRIVER = ProviderDriverKind.make("claudeAgent");
const TEST_DRIVER = ProviderDriverKind.make("testDriver");
const CLAUDE_HISTORY_ROOT = "00000000-0000-4000-8000-000000000951";
const CLAUDE_HISTORY_RUNTIME = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000952");

type LegacyProviderRuntimeEvent = {
  readonly type: string;
  readonly eventId: EventId;
  readonly provider: ProviderDriverKind;
  readonly createdAt: string;
  readonly threadId: ThreadId;
  readonly turnId?: string | undefined;
  readonly itemId?: string | undefined;
  readonly requestId?: string | undefined;
  readonly payload?: unknown | undefined;
  readonly [key: string]: unknown;
};

function makeFakeCodexAdapter(provider: ProviderDriverKind = CODEX_DRIVER) {
  const controlTask = vi.fn(
    (
      _input: ProviderTaskControlInput,
    ): Effect.Effect<ProviderTaskControlResult, ProviderAdapterError> =>
      Effect.succeed({ status: "accepted" }),
  );
  const sessions = new Map<ThreadId, ProviderSession>();
  let runtimeEventPubSub = Effect.runSync(PubSub.unbounded<ProviderRuntimeEvent>());

  const startSession = vi.fn(
    (input: ProviderSessionStartInput): Effect.Effect<ProviderSession, ProviderAdapterError> =>
      Effect.sync(() => {
        const now = "2026-01-01T00:00:00.000Z";
        const resumeCursor =
          input.resumeCursor ??
          (provider === CLAUDE_AGENT_DRIVER
            ? { resume: CLAUDE_HISTORY_ROOT }
            : { opaque: `resume-${String(input.threadId)}` });
        const claudeHistoryRoot =
          provider === CLAUDE_AGENT_DRIVER
            ? normalizeClaudeSubagentHistoryRoot(resumeCursor)
            : undefined;
        const session: ProviderSession = {
          provider,
          ...(input.providerInstanceId !== undefined
            ? { providerInstanceId: input.providerInstanceId }
            : {}),
          status: "ready",
          runtimeMode: input.runtimeMode,
          threadId: input.threadId,
          resumeCursor,
          ...(provider === CLAUDE_AGENT_DRIVER
            ? { subagentRuntimeId: CLAUDE_HISTORY_RUNTIME }
            : {}),
          ...(claudeHistoryRoot ? { subagentHistoryResumeCursor: claudeHistoryRoot } : {}),
          cwd: input.cwd ?? process.cwd(),
          ...(input.maxConcurrentSubagents !== undefined
            ? { maxConcurrentSubagents: input.maxConcurrentSubagents }
            : {}),
          ...(input.codexContextWindowOverride !== undefined
            ? { codexContextWindowOverride: input.codexContextWindowOverride }
            : {}),
          createdAt: now,
          updatedAt: now,
        };
        sessions.set(session.threadId, session);
        return session;
      }),
  );

  const sendTurn = vi.fn(
    (
      input: ProviderSendTurnInput,
    ): Effect.Effect<ProviderTurnStartResult, ProviderAdapterError> => {
      if (!sessions.has(input.threadId)) {
        return Effect.fail(
          new ProviderAdapterSessionNotFoundError({
            provider,
            threadId: input.threadId,
          }),
        );
      }

      return Effect.succeed({
        threadId: input.threadId,
        turnId: TurnId.make(`turn-${String(input.threadId)}`),
      });
    },
  );

  const forkSession = vi.fn(
    (
      input: ProviderSessionForkInput,
    ): Effect.Effect<ProviderSessionForkResult, ProviderAdapterError> => {
      const source = sessions.get(input.sourceThreadId);
      if (!source) {
        return Effect.fail(
          new ProviderAdapterSessionNotFoundError({
            provider,
            threadId: input.sourceThreadId,
          }),
        );
      }
      return Effect.succeed({
        operationId: input.operationId,
        sourceThreadId: input.sourceThreadId,
        targetThreadId: input.targetThreadId,
        provider,
        providerInstanceId: source.providerInstanceId ?? ProviderInstanceId.make(String(provider)),
        runtimeMode: source.runtimeMode,
        ...(source.maxConcurrentSubagents !== undefined
          ? { maxConcurrentSubagents: source.maxConcurrentSubagents }
          : {}),
        ...(source.codexContextWindowOverride !== undefined
          ? { codexContextWindowOverride: source.codexContextWindowOverride }
          : {}),
        ...(source.cwd !== undefined ? { cwd: source.cwd } : {}),
        resumeCursor: { opaque: `fork-${String(input.targetThreadId)}` },
      });
    },
  );

  const discardSessionFork = vi.fn((): Effect.Effect<void, ProviderAdapterError> => Effect.void);

  const steerTurn = vi.fn(
    (
      input: ProviderSteerTurnInput,
    ): Effect.Effect<ProviderTurnSteerResult, ProviderAdapterError> => {
      if (!sessions.has(input.threadId)) {
        return Effect.fail(
          new ProviderAdapterSessionNotFoundError({
            provider,
            threadId: input.threadId,
          }),
        );
      }

      return Effect.succeed({
        threadId: input.threadId,
        turnId: input.expectedTurnId,
      });
    },
  );

  const interruptTurn = vi.fn(
    (_threadId: ThreadId, _turnId?: TurnId): Effect.Effect<void, ProviderAdapterError> =>
      Effect.void,
  );

  const respondToRequest = vi.fn(
    (
      _threadId: ThreadId,
      _requestId: string,
      _decision: ProviderApprovalDecision,
    ): Effect.Effect<void, ProviderAdapterError> => Effect.void,
  );

  const respondToUserInput = vi.fn(
    (
      _threadId: ThreadId,
      _requestId: string,
      _answers: Record<string, unknown>,
      _unanswered?: ProviderUserInputUnanswered,
    ): Effect.Effect<void, ProviderAdapterError> => Effect.void,
  );

  const stopSession = vi.fn((threadId: ThreadId): Effect.Effect<void, ProviderAdapterError> =>
    Effect.sync(() => {
      sessions.delete(threadId);
    }),
  );

  const compactThread = vi.fn((_threadId: ThreadId) => Effect.void);

  const listSessions = vi.fn((): Effect.Effect<ReadonlyArray<ProviderSession>> =>
    Effect.sync(() => Array.from(sessions.values())),
  );

  const hasSession = vi.fn((threadId: ThreadId): Effect.Effect<boolean> =>
    Effect.succeed(sessions.has(threadId)),
  );

  const readThread = vi.fn(
    (
      threadId: ThreadId,
    ): Effect.Effect<
      {
        threadId: ThreadId;
        turns: ReadonlyArray<{ id: TurnId; items: readonly [] }>;
      },
      ProviderAdapterError
    > =>
      Effect.succeed({
        threadId,
        turns: [{ id: asTurnId("turn-1"), items: [] }],
      }),
  );

  const readSubagentDetail = vi.fn(
    (
      _threadId: ThreadId,
      subagentId: string,
    ): Effect.Effect<ProviderSubagentDetail, ProviderAdapterError> =>
      Effect.succeed({
        messages: [
          { key: "m0", role: "user", text: `Assignment for ${subagentId}` },
          { key: "m1", role: "assistant", text: "Completed safely." },
        ],
        gaps: [],
        truncated: false,
      }),
  );

  const rollbackThread = vi.fn(
    (
      threadId: ThreadId,
      _numTurns: number,
    ): Effect.Effect<{ threadId: ThreadId; turns: readonly [] }, ProviderAdapterError> =>
      Effect.succeed({ threadId, turns: [] }),
  );

  const stopAll = vi.fn((): Effect.Effect<void, ProviderAdapterError> =>
    Effect.sync(() => {
      sessions.clear();
    }),
  );

  const adapter: ProviderAdapterShape<ProviderAdapterError> = {
    provider,
    capabilities: {
      userInputUnanswered: provider === CLAUDE_AGENT_DRIVER,
      codexFailedRootRestart: provider === CODEX_DRIVER,
      subagentPolicyContinuation: provider === CODEX_DRIVER,
      sessionModelSwitch: "in-session",
      manualCompaction: provider === CODEX_DRIVER ? "supported" : "unsupported",
      liveSteer:
        provider === CODEX_DRIVER || provider === CLAUDE_AGENT_DRIVER ? "supported" : "unsupported",
      sessionFork:
        provider === CODEX_DRIVER || provider === CLAUDE_AGENT_DRIVER ? "supported" : "unsupported",
    },
    controlTask,
    startSession,
    forkSession,
    discardSessionFork,
    compactThread,
    sendTurn,
    steerTurn,
    interruptTurn,
    respondToRequest,
    respondToUserInput,
    stopSession,
    listSessions,
    hasSession,
    readThread,
    ...(provider === CODEX_DRIVER || provider === CLAUDE_AGENT_DRIVER
      ? { readSubagentDetail }
      : {}),
    rollbackThread,
    stopAll,
    get streamEvents() {
      return Stream.fromPubSub(runtimeEventPubSub);
    },
  };

  const emit = (event: LegacyProviderRuntimeEvent): void => {
    Effect.runSync(PubSub.publish(runtimeEventPubSub, event as unknown as ProviderRuntimeEvent));
  };

  const replaceEventStream = (): void => {
    const previous = runtimeEventPubSub;
    runtimeEventPubSub = Effect.runSync(PubSub.unbounded<ProviderRuntimeEvent>());
    Effect.runSync(PubSub.shutdown(previous));
  };

  const updateSession = (
    threadId: ThreadId,
    update: (session: ProviderSession) => ProviderSession,
  ): void => {
    const existing = sessions.get(threadId);
    if (!existing) {
      return;
    }
    sessions.set(threadId, update(existing));
  };

  return {
    adapter,
    controlTask,
    emit,
    updateSession,
    startSession,
    forkSession,
    discardSessionFork,
    compactThread,
    sendTurn,
    steerTurn,
    interruptTurn,
    respondToRequest,
    respondToUserInput,
    stopSession,
    listSessions,
    hasSession,
    readThread,
    readSubagentDetail,
    rollbackThread,
    stopAll,
    replaceEventStream,
  };
}

const advanceTestClock = (ms: number) =>
  TestClock.adjust(`${ms} millis`).pipe(Effect.andThen(Effect.yieldNow));

/** Isolated transaction fixture: real migrated directory/store, synthetic
 * provider lifecycle only. It does not share the routing suite's database, so
 * an intentionally unresolved rewind fence cannot pollute another test. */
function makeTransactionalClaudeRewindFixture(withCallback = true, baseline = false) {
  const claude = makeFakeCodexAdapter(CLAUDE_AGENT_DRIVER);
  const originalStart = claude.startSession.getMockImplementation()!;
  let starts = 0;
  claude.startSession.mockImplementation((input) =>
    originalStart(input).pipe(
      Effect.map((session) => {
        const qualified = {
          ...session,
          subagentRuntimeId:
            ++starts === 1
              ? "e1904de9-a6e5-42b6-80dc-ea37a03ab616"
              : "0ce6c0e7-dcdc-4d89-aacb-110610fca13c",
        };
        claude.updateSession(input.threadId, () => qualified);
        return qualified;
      }),
    ),
  );
  const candidateCursor = baseline
    ? undefined
    : { resume: "synthetic-rewound-native-session", turnCount: 1 };
  const prepare = vi.fn(
    (
      threadId: ThreadId,
      _numTurns?: number,
      _boundary?: {
        readonly firstRemovedTurnId: TurnId;
        readonly retainedTurnCount: number;
        readonly coldSession?: ProviderSession;
      },
    ): Effect.Effect<ProviderSession, ProviderAdapterError> =>
      Effect.gen(function* () {
        const session = (yield* claude.listSessions()).find((entry) => entry.threadId === threadId);
        if (!session)
          return yield* new ProviderAdapterSessionNotFoundError({
            provider: "claudeAgent",
            threadId,
          });
        // Match the real adapter's retirement boundary: no live query is left to
        // answer a follow-up against the history that was just prepared away.
        yield* claude.stopSession(threadId);
        return {
          provider: session.provider,
          providerInstanceId: session.providerInstanceId!,
          threadId,
          runtimeMode: session.runtimeMode,
          cwd: session.cwd!,
          status: "closed",
          resumeCursor: candidateCursor,
          createdAt: session.createdAt,
          updatedAt: session.updatedAt,
        };
      }),
  );
  const adapter: ProviderAdapterShape<ProviderAdapterError> = {
    ...claude.adapter,
    ...(withCallback ? { prepareRollbackThread: prepare } : {}),
  };
  const registry = Layer.succeed(
    ProviderAdapterRegistry,
    makeAdapterRegistryMock({ [CLAUDE_AGENT_DRIVER]: adapter }),
  );
  const repository = ProviderSessionRuntimeRepositoryLive.pipe(
    Layer.provide(SqlitePersistenceTest),
  );
  const directory = ProviderSessionDirectoryLive.pipe(Layer.provide(repository));
  const layer = Layer.mergeAll(
    makeProviderServiceLive().pipe(
      Layer.provide(registry),
      Layer.provide(directory),
      Layer.provide(defaultServerSettingsLayer),
      Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
    ),
    directory,
    repository,
    SqlitePersistenceTest,
    NodeServices.layer,
  );
  const threadId = asThreadId("transactional-rewind");
  const startInput = {
    threadId,
    provider: CLAUDE_AGENT_DRIVER,
    providerInstanceId: claudeAgentInstanceId,
    runtimeMode: "approval-required" as const,
  };
  const input = {
    threadId,
    operationId: "2d157a02-7309-45ee-8b1c-4bf5da146a51",
    numTurns: 2,
    firstRemovedTurnId: asTurnId("first-removed-turn"),
    retainedTurnCount: baseline ? 0 : 1,
    expectedControlSequence: 0,
  };
  return { layer, claude, prepare, candidateCursor, threadId, startInput, input };
}

for (const baseline of [false, true])
  it.effect(
    `ProviderService fences work until prepare, commit and accepted projection finish agree (${baseline ? "empty baseline" : "retained prefix"})`,
    () => {
      const fixture = makeTransactionalClaudeRewindFixture(true, baseline);
      return Effect.gen(function* () {
        const provider = yield* ProviderService;
        const directory = yield* ProviderSessionDirectory;
        const sql = yield* SqlClient.SqlClient;
        yield* provider.startSession(fixture.threadId, fixture.startInput);
        assert.isDefined(provider.prepareConversationRollback);
        assert.isDefined(provider.commitConversationRollback);
        assert.isDefined(provider.finishConversationRollback);
        yield* provider.prepareConversationRollback!(fixture.input);
        yield* provider.prepareConversationRollback!(fixture.input);
        assert.equal(fixture.prepare.mock.calls.length, 1);
        const work = [
          provider.startSession(fixture.threadId, fixture.startInput),
          provider.sendTurn({
            threadId: fixture.threadId,
            input: "must stay unsent",
            attachments: [],
          }),
          provider.steerTurn({
            threadId: fixture.threadId,
            expectedTurnId: asTurnId("old-turn"),
            input: "must not steer",
            attachments: [],
          }),
          provider.respondToRequest({
            threadId: fixture.threadId,
            requestId: asRequestId("old-approval"),
            decision: "accept",
          }),
        ];
        for (const operation of work) assert.equal((yield* Effect.exit(operation))._tag, "Failure");
        assert.equal(fixture.claude.startSession.mock.calls.length, 1);
        assert.equal(fixture.claude.sendTurn.mock.calls.length, 0);
        assert.equal(fixture.claude.steerTurn.mock.calls.length, 0);
        assert.equal(fixture.claude.respondToRequest.mock.calls.length, 0);
        yield* provider.commitConversationRollback!(fixture.input);
        yield* provider.commitConversationRollback!(fixture.input);
        assert.equal((yield* directory.rewinds!.read(fixture.threadId))?.phase, "committed");
        assert.equal(
          (yield* Effect.exit(
            provider.finishConversationRollback!({ ...fixture.input, outcome: "committed" }),
          ))._tag,
          "Failure",
        );
        for (const operation of work) assert.equal((yield* Effect.exit(operation))._tag, "Failure");
        const completedAt = "2026-10-04T00:00:00.000Z";
        yield* sql`INSERT INTO orchestration_events
      (sequence,event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,command_id,actor_kind,payload_json,metadata_json)
      VALUES (1,'synthetic-revert-event','thread',${fixture.threadId},1,'thread.reverted',${completedAt},'synthetic-completion','server',
        ${encodeProviderJsonString({ threadId: fixture.threadId, turnCount: fixture.input.retainedTurnCount })},'{}')`;
        yield* sql`INSERT INTO orchestration_command_receipts
      (command_id,aggregate_kind,aggregate_id,accepted_at,result_sequence,status)
      VALUES ('synthetic-completion','thread',${fixture.threadId},${completedAt},1,'accepted')`;
        const finish = {
          ...fixture.input,
          outcome: "committed" as const,
          completionCommandId: "synthetic-completion",
        };
        yield* provider.finishConversationRollback!(finish);
        yield* provider.finishConversationRollback!(finish);
        if (baseline) {
          const [saved] = yield* sql<{
            runtime_payload_json: string;
            candidate_session_json: string;
          }>`
            SELECT r.runtime_payload_json,w.candidate_session_json FROM provider_session_runtime r
            JOIN provider_conversation_rewinds w ON w.thread_id=r.thread_id WHERE r.thread_id=${fixture.threadId}`;
          assert.isDefined(saved);
          const payload = decodeProviderJsonString(saved!.runtime_payload_json);
          const candidate = decodeProviderJsonString(saved!.candidate_session_json);
          // These mutations simulate unrelated or stale durable state. None
          // may turn an absent cursor into permission for a fresh conversation.
          for (const changed of [
            { label: "unfinished", phase: "committed" },
            { label: "aborted", phase: "aborted" },
            { label: "account", candidate: { ...candidate, providerInstanceId: "other-claude" } },
            { label: "cwd", candidate: { ...candidate, cwd: path.join(os.tmpdir(), "other-cwd") } },
            { label: "permission", candidate: { ...candidate, runtimeMode: "full-access" } },
            {
              label: "candidate cursor",
              candidate: {
                ...candidate,
                resumeCursor: { resume: "other-native-history", turnCount: 1 },
              },
            },
            {
              label: "new generation",
              payload: { ...payload, subagentRuntimeId: "4ed7dbd1-a4e7-4ed7-ad46-041339384945" },
            },
            { label: "active turn", payload: { ...payload, activeTurnId: "another-turn" } },
            {
              label: "later restart",
              payload: { ...payload, lastRuntimeEvent: "provider.runtime.restart" },
            },
          ]) {
            yield* sql`UPDATE provider_session_runtime SET runtime_payload_json=${encodeProviderJsonString(changed.payload ?? payload)}
              WHERE thread_id=${fixture.threadId}`;
            yield* sql`UPDATE provider_conversation_rewinds
              SET phase=${changed.phase ?? "finished"},candidate_session_json=${encodeProviderJsonString(changed.candidate ?? candidate)}
              WHERE thread_id=${fixture.threadId}`;
            const refused = yield* provider
              .sendTurn({ threadId: fixture.threadId, input: "must stay unsent", attachments: [] })
              .pipe(Effect.flip);
            assert.equal(refused._tag, "ProviderValidationError", changed.label);
            assert.equal(fixture.claude.startSession.mock.calls.length, 1, changed.label);
            yield* sql`UPDATE provider_conversation_rewinds SET phase='finished',candidate_session_json=${saved!.candidate_session_json}
              WHERE thread_id=${fixture.threadId}`;
            yield* sql`UPDATE provider_session_runtime SET runtime_payload_json=${saved!.runtime_payload_json}
              WHERE thread_id=${fixture.threadId}`;
          }
        }
        yield* provider.sendTurn({
          threadId: fixture.threadId,
          input: "new retained-history input",
          attachments: [],
        });
        assert.equal(fixture.claude.startSession.mock.calls.length, 2);
        assert.deepEqual(
          fixture.claude.startSession.mock.calls[1]?.[0].resumeCursor,
          fixture.candidateCursor,
        );
        assert.equal(fixture.claude.sendTurn.mock.calls.length, 1);
      }).pipe(Effect.provide(fixture.layer));
    },
  );

for (const concurrentResult of ["committed", "identity-replaced"] as const) {
  it.effect(`ProviderService re-observes a rewind commit CAS after ${concurrentResult}`, () => {
    const fixture = makeTransactionalClaudeRewindFixture();
    return Effect.gen(function* () {
      const provider = yield* ProviderService;
      const directory = yield* ProviderSessionDirectory;
      const sql = yield* SqlClient.SqlClient;
      yield* provider.startSession(fixture.threadId, fixture.startInput);
      yield* provider.prepareConversationRollback!(fixture.input);
      const commit = directory.rewinds!.commit;
      const intercepted = vi.spyOn(directory.rewinds!, "commit").mockImplementationOnce((input) =>
        Effect.gen(function* () {
          if (concurrentResult === "committed") {
            assert.equal(yield* commit(input), true);
          } else {
            yield* sql`UPDATE provider_conversation_rewinds
              SET operation_id='ded73bce-dcc1-45cb-9aeb-02c54e6897df'
              WHERE thread_id=${fixture.threadId}`.pipe(Effect.orDie);
          }
          // Simulate another SQL writer winning between service observation
          // and this coordinator's guarded switch. No real provider is used.
          return false;
        }),
      );
      const result = yield* provider.commitConversationRollback!(fixture.input).pipe(Effect.exit);
      intercepted.mockRestore();
      if (concurrentResult === "committed") {
        assert.equal(result._tag, "Success");
        const binding = Option.getOrThrow(yield* directory.getBinding(fixture.threadId));
        assert.deepEqual(binding.resumeCursor, fixture.candidateCursor);
      } else {
        assert.equal(result._tag, "Failure");
        if (result._tag === "Failure")
          assert.include(Cause.pretty(result.cause), "ProviderAdapterRewindOutcomeUnknownError");
      }
    }).pipe(Effect.provide(fixture.layer));
  });
}

for (const phase of ["prepared", "committed"] as const) {
  it.effect(
    `ProviderService refuses restart before any side effects for a closed ${phase} rewind`,
    () => {
      const fixture = makeTransactionalClaudeRewindFixture();
      return Effect.gen(function* () {
        const provider = yield* ProviderService;
        const directory = yield* ProviderSessionDirectory;
        const otherThread = asThreadId("restart-other-active");
        yield* provider.startSession(fixture.threadId, fixture.startInput);
        yield* provider.startSession(otherThread, { ...fixture.startInput, threadId: otherThread });
        yield* provider.prepareConversationRollback!(fixture.input);
        if (phase === "committed") yield* provider.commitConversationRollback!(fixture.input);
        const before = yield* directory.listBindings();
        const error = yield* provider
          .restartProviderRuntime({ instanceId: claudeAgentInstanceId })
          .pipe(Effect.flip);
        assert.equal(error._tag, "ProviderValidationError");
        assert.equal(fixture.claude.stopAll.mock.calls.length, 0);
        assert.deepEqual(yield* directory.listBindings(), before);
        assert.isTrue(yield* fixture.claude.hasSession(otherThread));
        assert.equal((yield* directory.rewinds!.read(fixture.threadId))?.phase, phase);
      }).pipe(Effect.provide(fixture.layer));
    },
  );
}

it.effect("ProviderService restart waits for an in-flight prepare and observes its fence", () => {
  const fixture = makeTransactionalClaudeRewindFixture();
  return Effect.gen(function* () {
    const provider = yield* ProviderService;
    const prepareEntered = yield* Deferred.make<void>();
    const releasePrepare = yield* Deferred.make<void>();
    const restartListed = yield* Deferred.make<void>();
    const originalPrepare = fixture.prepare.getMockImplementation()!;
    fixture.prepare.mockImplementation((threadId) =>
      Deferred.succeed(prepareEntered, undefined).pipe(
        Effect.andThen(Deferred.await(releasePrepare)),
        Effect.andThen(originalPrepare(threadId)),
      ),
    );
    yield* provider.startSession(fixture.threadId, fixture.startInput);
    const prepare = yield* provider.prepareConversationRollback!(fixture.input).pipe(
      Effect.forkChild,
    );
    yield* Deferred.await(prepareEntered);
    const originalList = fixture.claude.listSessions.getMockImplementation()!;
    fixture.claude.listSessions.mockImplementationOnce(() =>
      originalList().pipe(Effect.tap(() => Deferred.succeed(restartListed, undefined))),
    );
    const restart = yield* provider
      .restartProviderRuntime({ instanceId: claudeAgentInstanceId })
      .pipe(Effect.exit, Effect.forkChild);
    yield* Deferred.await(restartListed);
    yield* Deferred.succeed(releasePrepare, undefined);
    yield* Fiber.join(prepare);
    const result = yield* Fiber.join(restart);
    assert.equal(result._tag, "Failure");
    assert.equal(fixture.claude.stopAll.mock.calls.length, 0);
  }).pipe(Effect.provide(fixture.layer));
});

it.effect(
  "ProviderService restart excludes new rewinds without blocking ordinary new sessions",
  () => {
    const fixture = makeTransactionalClaudeRewindFixture();
    return Effect.gen(function* () {
      const provider = yield* ProviderService;
      const directory = yield* ProviderSessionDirectory;
      yield* provider.startSession(fixture.threadId, fixture.startInput);
      const listed = yield* Deferred.make<void>();
      const releaseList = yield* Deferred.make<void>();
      const initial = yield* fixture.claude.listSessions();
      fixture.claude.listSessions.mockImplementationOnce(() =>
        Deferred.succeed(listed, undefined).pipe(
          Effect.andThen(Deferred.await(releaseList)),
          Effect.as(initial),
        ),
      );
      const restart = yield* provider
        .restartProviderRuntime({ instanceId: claudeAgentInstanceId })
        .pipe(Effect.forkChild);
      yield* Deferred.await(listed);
      const newThreadId = asThreadId("restart-new-thread");
      const start = { ...fixture.startInput, threadId: newThreadId };
      yield* provider.startSession(newThreadId, start);
      const input = { ...fixture.input, threadId: newThreadId };
      const error = yield* provider.prepareConversationRollback!(input).pipe(Effect.flip);
      assert.equal(error._tag, "ProviderValidationError");
      assert.isNull(yield* directory.rewinds!.read(newThreadId));
      assert.equal(fixture.prepare.mock.calls.length, 0);
      yield* Deferred.succeed(releaseList, undefined);
      yield* Fiber.join(restart);
      // The scoped exclusion ends with restart, including ordinary teardown.
      yield* provider.startSession(newThreadId, start);
      yield* provider.prepareConversationRollback!(input);
      assert.equal(fixture.prepare.mock.calls.length, 1);
    }).pipe(Effect.provide(fixture.layer));
  },
);

it.effect("ProviderService refreshes stale restart inventory after a rewind fully commits", () => {
  const fixture = makeTransactionalClaudeRewindFixture();
  return Effect.gen(function* () {
    const provider = yield* ProviderService;
    const directory = yield* ProviderSessionDirectory;
    const sql = yield* SqlClient.SqlClient;
    yield* provider.startSession(fixture.threadId, fixture.startInput);
    const stale = yield* fixture.claude.listSessions();
    const prepareEntered = yield* Deferred.make<void>();
    const releasePrepare = yield* Deferred.make<void>();
    const listed = yield* Deferred.make<void>();
    const releaseList = yield* Deferred.make<void>();
    const originalPrepare = fixture.prepare.getMockImplementation()!;
    fixture.prepare.mockImplementation((threadId) =>
      Deferred.succeed(prepareEntered, undefined).pipe(
        Effect.andThen(Deferred.await(releasePrepare)),
        Effect.andThen(originalPrepare(threadId)),
      ),
    );
    const prepare = yield* provider.prepareConversationRollback!(fixture.input).pipe(
      Effect.forkChild,
    );
    yield* Deferred.await(prepareEntered);
    fixture.claude.listSessions.mockImplementationOnce(() =>
      Deferred.succeed(listed, undefined).pipe(
        Effect.andThen(Deferred.await(releaseList)),
        Effect.as(stale),
      ),
    );
    const restart = yield* provider
      .restartProviderRuntime({ instanceId: claudeAgentInstanceId })
      .pipe(Effect.forkChild);
    yield* Deferred.await(listed);
    yield* Deferred.succeed(releasePrepare, undefined);
    yield* Fiber.join(prepare);
    yield* provider.commitConversationRollback!(fixture.input);
    const completedAt = "2026-10-04T00:00:00.000Z";
    yield* sql`INSERT INTO orchestration_events
      (sequence,event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,command_id,actor_kind,payload_json,metadata_json)
      VALUES (1,'restart-revert-event','thread',${fixture.threadId},1,'thread.reverted',${completedAt},'restart-completion','server',
        ${encodeProviderJsonString({ threadId: fixture.threadId, turnCount: 1 })},'{}')`;
    yield* sql`INSERT INTO orchestration_command_receipts
      (command_id,aggregate_kind,aggregate_id,accepted_at,result_sequence,status)
      VALUES ('restart-completion','thread',${fixture.threadId},${completedAt},1,'accepted')`;
    yield* provider.finishConversationRollback!({
      ...fixture.input,
      outcome: "committed",
      completionCommandId: "restart-completion",
    });
    yield* Deferred.succeed(releaseList, undefined);
    const result = yield* Fiber.join(restart);
    assert.equal(result.stoppedSessionCount, 0);
    assert.equal(fixture.claude.stopAll.mock.calls.length, 1);
    const binding = Option.getOrThrow(yield* directory.getBinding(fixture.threadId));
    assert.deepEqual(binding.resumeCursor, fixture.candidateCursor);
  }).pipe(Effect.provide(fixture.layer));
});

for (const refusal of ["definite", "unknown", "transport", "unsupported"] as const) {
  it.effect(
    `ProviderService preserves the correct rewind fence after ${refusal} preparation`,
    () => {
      const fixture = makeTransactionalClaudeRewindFixture(refusal !== "unsupported");
      if (refusal !== "unsupported")
        fixture.prepare.mockImplementation(() =>
          Effect.fail(
            refusal === "unknown"
              ? new ProviderAdapterRewindOutcomeUnknownError({})
              : refusal === "transport"
                ? new ProviderAdapterRequestError({
                    provider: "claudeAgent",
                    method: "prepareRollbackThread",
                    detail: "synthetic lost response",
                  })
                : new ProviderAdapterValidationError({
                    provider: "claudeAgent",
                    operation: "prepareRollbackThread",
                    issue: "definite synthetic refusal",
                  }),
          ),
        );
      return Effect.gen(function* () {
        const provider = yield* ProviderService;
        const directory = yield* ProviderSessionDirectory;
        yield* provider.startSession(fixture.threadId, fixture.startInput);
        assert.equal(
          (yield* Effect.exit(provider.prepareConversationRollback!(fixture.input)))._tag,
          "Failure",
        );
        const phase = (yield* directory.rewinds!.read(fixture.threadId))?.phase;
        assert.equal(
          phase,
          refusal === "unknown" || refusal === "transport"
            ? "preparing"
            : refusal === "definite"
              ? "refused"
              : undefined,
        );
        const send = yield* Effect.exit(
          provider.sendTurn({
            threadId: fixture.threadId,
            input: "after preparation",
            attachments: [],
          }),
        );
        const uncertain = refusal === "unknown" || refusal === "transport";
        assert.equal(send._tag, uncertain ? "Failure" : "Success");
        assert.equal(fixture.claude.sendTurn.mock.calls.length, uncertain ? 0 : 1);
        assert.equal(fixture.claude.startSession.mock.calls.length, 1);
      }).pipe(Effect.provide(fixture.layer));
    },
  );
}

it.effect("ProviderService prepares and commits cold rewind for a stopped Claude session", () => {
  const fixture = makeTransactionalClaudeRewindFixture();
  fixture.prepare.mockImplementation((threadId, _numTurns, boundary) => {
    assert.isDefined(boundary?.coldSession);
    assert.equal(boundary!.coldSession!.status, "closed");
    assert.equal(boundary!.coldSession!.subagentRuntimeId, undefined);
    return Effect.succeed({
      provider: CLAUDE_AGENT_DRIVER,
      providerInstanceId: claudeAgentInstanceId,
      threadId,
      runtimeMode: "approval-required",
      cwd: boundary!.coldSession!.cwd!,
      status: "closed",
      resumeCursor: fixture.candidateCursor,
      createdAt: boundary!.coldSession!.createdAt,
      updatedAt: boundary!.coldSession!.updatedAt,
    });
  });
  return Effect.gen(function* () {
    const provider = yield* ProviderService;
    const directory = yield* ProviderSessionDirectory;
    const sql = yield* SqlClient.SqlClient;
    yield* provider.startSession(fixture.threadId, {
      ...fixture.startInput,
      cwd: "/synthetic-cold-cwd",
      resumeCursor: { resume: "71000000-0000-4000-8000-000000000001", turnCount: 3 },
    });
    yield* provider.stopSession({ threadId: fixture.threadId });
    assert.lengthOf(yield* fixture.claude.listSessions(), 0);

    yield* provider.prepareConversationRollback!(fixture.input);
    const prepared = yield* directory.rewinds!.read(fixture.threadId);
    assert.equal(prepared?.phase, "prepared");
    assert.equal(prepared?.runtimeId, "stopped:cold");

    yield* provider.commitConversationRollback!(fixture.input);
    const completedAt = "2026-10-04T00:00:00.000Z";
    yield* sql`INSERT INTO orchestration_events
      (sequence,event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,command_id,actor_kind,payload_json,metadata_json)
      VALUES (1,'cold-revert-event','thread',${fixture.threadId},1,'thread.reverted',${completedAt},'cold-completion','server',
        ${encodeProviderJsonString({ threadId: fixture.threadId, turnCount: 1 })},'{}')`;
    yield* sql`INSERT INTO orchestration_command_receipts
      (command_id,aggregate_kind,aggregate_id,accepted_at,result_sequence,status)
      VALUES ('cold-completion','thread',${fixture.threadId},${completedAt},1,'accepted')`;
    yield* provider.finishConversationRollback!({
      ...fixture.input,
      outcome: "committed",
      completionCommandId: "cold-completion",
    });
    const binding = Option.getOrThrow(yield* directory.getBinding(fixture.threadId));
    assert.deepEqual(binding.resumeCursor, fixture.candidateCursor);
  }).pipe(Effect.provide(fixture.layer));
});

/** A settings reload drops the old scoped adapter without delivering an exit. */
function makeReloadableProviderServiceFixture() {
  const codex = makeFakeCodexAdapter();
  const claude = makeFakeCodexAdapter(CLAUDE_AGENT_DRIVER);
  const replacement = makeFakeCodexAdapter();
  const adapters = new Map([
    [codexInstanceId, codex.adapter],
    [claudeAgentInstanceId, claude.adapter],
  ]);
  const changes = Effect.runSync(PubSub.unbounded<void>());
  const base = makeAdapterRegistryMock({
    [CODEX_DRIVER]: codex.adapter,
    [CLAUDE_AGENT_DRIVER]: claude.adapter,
  });
  const registry: ProviderAdapterRegistryShape = {
    ...base,
    getByInstance: (instanceId) =>
      Effect.suspend(() => {
        const adapter = adapters.get(instanceId);
        return adapter === undefined
          ? Effect.fail(new ProviderUnsupportedError({ provider: CODEX_DRIVER }))
          : Effect.succeed(adapter);
      }),
    listInstances: () => Effect.sync(() => Array.from(adapters.keys())),
    streamChanges: Stream.fromPubSub(changes),
    subscribeChanges: PubSub.subscribe(changes),
  };
  const repositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
    Layer.provide(SqlitePersistenceTest),
  );
  const directoryLayer = ProviderSessionDirectoryLive.pipe(Layer.provide(repositoryLayer));
  const layer = Layer.mergeAll(
    directoryLayer,
    makeProviderServiceLive().pipe(
      Layer.provide(Layer.succeed(ProviderAdapterRegistry, registry)),
      Layer.provide(directoryLayer),
      Layer.provide(defaultServerSettingsLayer),
      Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
    ),
  );
  const replace = (adapter: ProviderAdapterShape<ProviderAdapterError> | undefined) =>
    Effect.sync(() => {
      if (adapter === undefined) adapters.delete(codexInstanceId);
      else adapters.set(codexInstanceId, adapter);
    }).pipe(Effect.andThen(PubSub.publish(changes, undefined)));
  const start = (threadId: ThreadId, instanceId = codexInstanceId) =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      yield* provider.startSession(threadId, {
        provider: instanceId === codexInstanceId ? CODEX_DRIVER : CLAUDE_AGENT_DRIVER,
        providerInstanceId: instanceId,
        threadId,
        runtimeMode: "full-access",
      });
      yield* provider.sendTurn({ threadId, input: "Work until stopped", attachments: [] });
    });
  return { layer, codex, claude, replacement, replace, start };
}

for (const scenario of [
  "running",
  "terminal before ACK",
  "legacy capability",
  "missing transfer",
  "wrong previous generation",
  "reused generation",
  "foreign native history",
  "Stop before ACK",
] as const) {
  it.effect(
    `ProviderService cold recovery binds only the accepted replacement owner: ${scenario}`,
    () => {
      const fixture = makeReloadableProviderServiceFixture();
      return Effect.gen(function* () {
        const provider = yield* ProviderService;
        const directory = yield* ProviderSessionDirectory;
        const threadId = asThreadId(`cold-service-owner-${scenario}`);
        const failedTurnId = asTurnId("cold-service-failed-root");
        const nextTurnId = asTurnId("cold-service-new-root");
        const previous = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000086");
        const replacement = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000087");
        const observedAt = "2026-01-01T00:00:02.000Z";
        const completedAt = "2026-01-01T00:00:03.000Z";
        const providerThreadId = "unchanged-private-service-history";
        yield* provider.startSession(threadId, {
          provider: CODEX_DRIVER,
          providerInstanceId: codexInstanceId,
          threadId,
          runtimeMode: "approval-required",
          resumeCursor: { threadId: providerThreadId },
        });
        fixture.codex.updateSession(threadId, (session) => ({
          ...session,
          subagentRuntimeId: previous,
          status: "ready",
          activeTurnId: undefined,
          codexRootTurnFailure: {
            turnId: failedTurnId,
            providerThreadId,
            observedAt,
            category: "transport",
          },
        }));
        yield* directory.upsert({
          threadId,
          provider: CODEX_DRIVER,
          providerInstanceId: codexInstanceId,
          status: "error",
          runtimePayload: {
            subagentRuntimeId: previous,
            activeTurnId: null,
            lastError: "Original failure",
          },
        });
        const before = Option.getOrThrow(yield* directory.getBinding(threadId));
        if (scenario === "legacy capability")
          Object.defineProperty(fixture.codex.adapter.capabilities, "codexFailedRootRestart", {
            value: undefined,
          });
        let beforeAck = before;
        fixture.codex.sendTurn.mockImplementationOnce(() =>
          Effect.gen(function* () {
            fixture.codex.updateSession(threadId, (session) => ({
              ...session,
              subagentRuntimeId: replacement,
              ...(scenario === "terminal before ACK"
                ? {
                    status: "ready" as const,
                    activeTurnId: undefined,
                    codexRootTurnFailure: {
                      turnId: nextTurnId,
                      providerThreadId,
                      observedAt: completedAt,
                      category: "transport" as const,
                    },
                    updatedAt: completedAt,
                  }
                : {
                    status: "running" as const,
                    activeTurnId: nextTurnId,
                    codexRootTurnFailure: undefined,
                  }),
            }));
            if (scenario === "Stop before ACK")
              yield* directory.upsert({
                threadId,
                provider: CODEX_DRIVER,
                providerInstanceId: codexInstanceId,
                status: "stopped",
                runtimePayload: { subagentRuntimeId: replacement, activeTurnId: null },
              });
            beforeAck = Option.getOrThrow(yield* directory.getBinding(threadId));
            return {
              threadId,
              turnId: nextTurnId,
              ...(scenario === "missing transfer"
                ? {}
                : {
                    recoverySession: {
                      previousSubagentRuntimeId:
                        scenario === "wrong previous generation" ? replacement : previous,
                      subagentRuntimeId: scenario === "reused generation" ? previous : replacement,
                      providerThreadId:
                        scenario === "foreign native history"
                          ? "foreign-private-history"
                          : providerThreadId,
                    },
                  }),
            };
          }).pipe(Effect.orDie),
        );
        const outcome = yield* provider
          .sendTurn({
            threadId,
            input: "Continue the unfinished work without repeating actions.",
            expectedFailedRoot: {
              turnId: failedTurnId,
              providerThreadId,
              subagentRuntimeId: previous,
              providerInstanceId: codexInstanceId,
              observedAt,
              restartSession: true,
            },
          })
          .pipe(Effect.exit);
        assert.equal(
          Exit.isSuccess(outcome),
          scenario === "running" ||
            scenario === "terminal before ACK" ||
            scenario === "Stop before ACK",
        );
        assert.equal(
          fixture.codex.sendTurn.mock.calls.length,
          scenario === "legacy capability" ? 0 : 1,
        );
        assert.equal(fixture.codex.startSession.mock.calls.length, 1);
        assert.equal(fixture.codex.steerTurn.mock.calls.length, 0);
        const final = Option.getOrThrow(yield* directory.getBinding(threadId));
        if (scenario === "running" || scenario === "terminal before ACK") {
          assert.equal(
            (final.runtimePayload as Record<string, unknown>).subagentRuntimeId,
            replacement,
          );
          // The durable directory deliberately calls an available native
          // process "running" even when its native session is ready/terminal.
          // Root liveness comes from activeTurnId and exact native failure,
          // not from this process-availability status scalar.
          assert.equal(final.status, "running");
          assert.equal(
            (final.runtimePayload as Record<string, unknown>).activeTurnId,
            scenario === "running" ? nextTurnId : null,
          );
          assert.deepEqual(final.resumeCursor, { threadId: providerThreadId });
          if (scenario === "terminal before ACK") {
            const native = (yield* fixture.codex.listSessions()).find(
              (session) => session.threadId === threadId,
            )!;
            assert.equal(native.status, "ready");
            assert.equal(native.activeTurnId, undefined);
            assert.equal(native.codexRootTurnFailure?.turnId, nextTurnId);
            assert.equal(
              (final.runtimePayload as Record<string, unknown>).lastRuntimeEvent,
              "turn.completed",
            );
            assert.equal(
              (final.runtimePayload as Record<string, unknown>).lastRuntimeEventAt,
              completedAt,
            );
          }
        } else assert.deepEqual(final, beforeAck);
      }).pipe(Effect.provide(fixture.layer));
    },
  );
}

for (const change of ["replacement", "removal", "missed-exit"] as const) {
  it.effect(`ProviderService reconciles owned orphan sessions after ${change}`, () => {
    const fixture = makeReloadableProviderServiceFixture();
    const runtimeId = "00000000-0000-4000-8000-000000000009";
    const originalStart = fixture.codex.startSession.getMockImplementation()!;
    fixture.codex.startSession.mockImplementation((input) =>
      originalStart(input).pipe(
        Effect.map((session) => {
          const qualified = { ...session, subagentRuntimeId: runtimeId };
          fixture.codex.updateSession(input.threadId, () => qualified);
          return qualified;
        }),
      ),
    );
    return Effect.gen(function* () {
      const provider = yield* ProviderService;
      const directory = yield* ProviderSessionDirectory;
      const threadId = asThreadId(`orphan-${change}`);
      const siblingId = asThreadId(`live-sibling-${change}`);
      const events: ProviderRuntimeEvent[] = [];
      yield* Stream.runForEach(provider.streamEvents, (event) =>
        Effect.sync(() => events.push(event)),
      ).pipe(Effect.forkChild);
      yield* advanceTestClock(1);
      yield* fixture.start(threadId);
      yield* fixture.start(siblingId, claudeAgentInstanceId);
      const before = Option.getOrThrow(yield* directory.getBinding(threadId));
      assert.equal((before.runtimePayload as Record<string, unknown>).subagentRuntimeId, runtimeId);

      // Simulate scope finalization dropping every live session and losing
      // its final stream notification. The service must supply that boundary.
      yield* fixture.codex.stopAll();
      if (change !== "missed-exit") {
        yield* fixture.replace(change === "removal" ? undefined : fixture.replacement.adapter);
      }
      yield* advanceTestClock(change === "missed-exit" ? 60_000 : 1);

      const after = Option.getOrThrow(yield* directory.getBinding(threadId));
      assert.equal(after.status, "stopped");
      assert.deepEqual(after.resumeCursor, before.resumeCursor);
      assert.equal((after.runtimePayload as Record<string, unknown>).activeTurnId, null);
      assert.equal(
        (after.runtimePayload as Record<string, unknown>).lastRuntimeEvent,
        "session.exited",
      );
      assert.equal(Option.getOrThrow(yield* directory.getBinding(siblingId)).status, "running");
      const exits = events.filter((event) => event.type === "session.exited");
      assert.equal(exits.length, 1);
      assert.equal(exits[0]?.threadId, threadId);
      assert.equal(exits[0]?.turnId, `turn-${threadId}`);
      assert.equal(exits[0]?.subagentRuntimeId, runtimeId);
      assert.equal(fixture.replacement.startSession.mock.calls.length, 0);
      yield* advanceTestClock(60_000);
      assert.equal(events.filter((event) => event.type === "session.exited").length, 1);
    }).pipe(Effect.provide(fixture.layer));
  });
}

it.effect("ProviderService orphan reconciliation preserves another runtime owner", () => {
  const fixture = makeReloadableProviderServiceFixture();
  return Effect.gen(function* () {
    const directory = yield* ProviderSessionDirectory;
    const threadId = asThreadId("orphan-different-owner");
    yield* fixture.start(threadId);
    yield* directory.upsert({
      threadId,
      provider: CODEX_DRIVER,
      providerInstanceId: codexInstanceId,
      runtimePayload: { runtimeOwnerId: "00000000-0000-4000-8000-000000000001" },
    });
    yield* fixture.codex.stopAll();
    yield* fixture.replace(fixture.replacement.adapter);
    yield* advanceTestClock(60_000);
    const binding = Option.getOrThrow(yield* directory.getBinding(threadId));
    assert.equal(binding.status, "running");
    assert.equal(
      (binding.runtimePayload as Record<string, unknown>).activeTurnId,
      `turn-${threadId}`,
    );
  }).pipe(Effect.provide(fixture.layer));
});

it.effect("ProviderService orphan reconciliation treats failed inventory as inconclusive", () => {
  const fixture = makeReloadableProviderServiceFixture();
  return Effect.gen(function* () {
    const directory = yield* ProviderSessionDirectory;
    const threadId = asThreadId("orphan-inventory-failed");
    yield* fixture.start(threadId);
    yield* fixture.codex.stopAll();
    fixture.replacement.listSessions.mockImplementation(() => Effect.die("inventory unavailable"));
    yield* fixture.replace(fixture.replacement.adapter);
    yield* advanceTestClock(1);
    assert.equal(Option.getOrThrow(yield* directory.getBinding(threadId)).status, "running");
    // A later conclusive observation repairs the binding; failed inventory
    // never freezes the periodic reconciliation fiber permanently.
    fixture.replacement.listSessions.mockImplementation(() => Effect.succeed([]));
    yield* advanceTestClock(60_000);
    assert.equal(Option.getOrThrow(yield* directory.getBinding(threadId)).status, "stopped");
  }).pipe(Effect.provide(fixture.layer));
});

it.effect(
  "ProviderService orphan reconciliation preserves a concurrently started replacement",
  () => {
    const fixture = makeReloadableProviderServiceFixture();
    return Effect.gen(function* () {
      const provider = yield* ProviderService;
      const directory = yield* ProviderSessionDirectory;
      const threadId = asThreadId("orphan-new-generation");
      yield* fixture.start(threadId);
      yield* fixture.codex.stopAll();
      const inventoryStarted = yield* Deferred.make<void>();
      const releaseInventory = yield* Deferred.make<void>();
      fixture.replacement.listSessions.mockImplementationOnce(() =>
        Deferred.succeed(inventoryStarted, undefined).pipe(
          Effect.andThen(Deferred.await(releaseInventory)),
          Effect.as([]),
        ),
      );
      yield* fixture.replace(fixture.replacement.adapter);
      yield* Deferred.await(inventoryStarted);
      // This start acquires the thread permit before reconciliation can do so.
      // Even if the stale inventory said empty, this new session must survive.
      yield* provider.startSession(threadId, {
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        threadId,
        runtimeMode: "full-access",
      });
      yield* Deferred.succeed(releaseInventory, undefined);
      yield* advanceTestClock(1);
      assert.isTrue(yield* fixture.replacement.hasSession(threadId));
      assert.equal(Option.getOrThrow(yield* directory.getBinding(threadId)).status, "running");
    }).pipe(Effect.provide(fixture.layer));
  },
);

it.effect("ProviderService orphan reconciliation leaves an explicit Stop terminal", () => {
  const fixture = makeReloadableProviderServiceFixture();
  return Effect.gen(function* () {
    const provider = yield* ProviderService;
    const directory = yield* ProviderSessionDirectory;
    const threadId = asThreadId("orphan-explicit-stop");
    const events: ProviderRuntimeEvent[] = [];
    yield* Stream.runForEach(provider.streamEvents, (event) =>
      Effect.sync(() => events.push(event)),
    ).pipe(Effect.forkChild);
    yield* advanceTestClock(1);
    yield* fixture.start(threadId);
    yield* provider.stopSession({ threadId });
    yield* fixture.replace(fixture.replacement.adapter);
    yield* advanceTestClock(60_000);
    assert.equal(Option.getOrThrow(yield* directory.getBinding(threadId)).status, "stopped");
    assert.equal(events.filter((event) => event.type === "session.exited").length, 0);
    assert.equal(fixture.replacement.startSession.mock.calls.length, 0);
  }).pipe(Effect.provide(fixture.layer));
});

it.effect(
  "ProviderService orphan reconciliation cleans idle bindings without recovery events",
  () => {
    const fixture = makeReloadableProviderServiceFixture();
    return Effect.gen(function* () {
      const provider = yield* ProviderService;
      const directory = yield* ProviderSessionDirectory;
      const threadId = asThreadId("orphan-idle-session");
      const events: ProviderRuntimeEvent[] = [];
      yield* Stream.runForEach(provider.streamEvents, (event) =>
        Effect.sync(() => events.push(event)),
      ).pipe(Effect.forkChild);
      yield* advanceTestClock(1);
      yield* provider.startSession(threadId, {
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        threadId,
        runtimeMode: "full-access",
      });
      yield* fixture.codex.stopAll();
      yield* fixture.replace(fixture.replacement.adapter);
      yield* advanceTestClock(1);
      assert.equal(Option.getOrThrow(yield* directory.getBinding(threadId)).status, "stopped");
      assert.equal(events.length, 0);
    }).pipe(Effect.provide(fixture.layer));
  },
);

it.effect("ProviderService orphan reconciliation bounds an inconclusive inventory timeout", () => {
  const fixture = makeReloadableProviderServiceFixture();
  return Effect.gen(function* () {
    const directory = yield* ProviderSessionDirectory;
    const threadId = asThreadId("orphan-inventory-timeout");
    yield* fixture.start(threadId);
    yield* fixture.codex.stopAll();
    fixture.replacement.listSessions.mockImplementationOnce(() => Effect.never);
    yield* fixture.replace(fixture.replacement.adapter);
    yield* advanceTestClock(5_001);
    assert.equal(Option.getOrThrow(yield* directory.getBinding(threadId)).status, "running");
    yield* advanceTestClock(60_000);
    assert.equal(Option.getOrThrow(yield* directory.getBinding(threadId)).status, "stopped");
  }).pipe(Effect.provide(fixture.layer));
});

it.effect(
  "ProviderService orphan reconciliation rechecks durable owner after inventory I/O",
  () => {
    const fixture = makeReloadableProviderServiceFixture();
    return Effect.gen(function* () {
      const directory = yield* ProviderSessionDirectory;
      const threadId = asThreadId("orphan-owner-generation-race");
      yield* fixture.start(threadId);
      yield* fixture.codex.stopAll();
      const checkStarted = yield* Deferred.make<void>();
      const releaseCheck = yield* Deferred.make<void>();
      fixture.replacement.hasSession.mockImplementationOnce(() =>
        Deferred.succeed(checkStarted, undefined).pipe(
          Effect.andThen(Deferred.await(releaseCheck)),
          Effect.as(false),
        ),
      );
      yield* fixture.replace(fixture.replacement.adapter);
      yield* Deferred.await(checkStarted);
      // A second process does not take this process's lifecycle permit. The
      // post-I/O re-read must therefore reject its distinct owner generation.
      yield* directory.upsert({
        threadId,
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        runtimePayload: { runtimeOwnerId: "00000000-0000-4000-8000-000000000002" },
      });
      yield* Deferred.succeed(releaseCheck, undefined);
      yield* advanceTestClock(1);
      assert.equal(Option.getOrThrow(yield* directory.getBinding(threadId)).status, "running");
    }).pipe(Effect.provide(fixture.layer));
  },
);

it.effect("ProviderService lists live sessions while another chat is stopping", () => {
  const fixture = makeReloadableProviderServiceFixture();
  return Effect.gen(function* () {
    const provider = yield* ProviderService;
    const directory = yield* ProviderSessionDirectory;
    const stoppingThread = asThreadId("heartbeat-inventory-a");
    const availableThread = asThreadId("heartbeat-inventory-b");
    const threadIds = [stoppingThread, availableThread];
    for (const threadId of threadIds) {
      yield* provider.startSession(threadId, {
        threadId,
        providerInstanceId: codexInstanceId,
        runtimeMode: "full-access",
      });
      const { turnId } = yield* provider.sendTurn({
        threadId,
        input: "Work until stopped",
        attachments: [],
      });
      fixture.codex.updateSession(threadId, (session) => ({
        ...session,
        status: "running",
        activeTurnId: turnId,
      }));
    }
    const initialBinding = Option.getOrThrow(yield* directory.getBinding(availableThread));
    const initialHeartbeat = (initialBinding.runtimePayload as Record<string, unknown>)
      .runtimeOwnerHeartbeatAt;

    const stopEntered = yield* Deferred.make<void>();
    const releaseStop = yield* Deferred.make<void>();
    const stopSession = fixture.codex.stopSession.getMockImplementation()!;
    fixture.codex.stopSession.mockImplementationOnce((threadId) =>
      Deferred.succeed(stopEntered, undefined).pipe(
        Effect.andThen(Deferred.await(releaseStop)),
        Effect.andThen(stopSession(threadId)),
      ),
    );
    const stop = yield* provider.stopSession({ threadId: stoppingThread }).pipe(Effect.forkChild);
    yield* Deferred.await(stopEntered);
    // Both leases are due while the exact native Stop still holds one chat's
    // lifecycle lock. Inventory and the other live lease can make progress.
    yield* advanceTestClock(PROVIDER_RUNTIME_OWNER_HEARTBEAT_INTERVAL_MS);
    const inventory = yield* provider
      .listSessions()
      .pipe(Effect.timeoutOption("1 second"), Effect.forkChild);
    yield* advanceTestClock(1_001);
    const observed = yield* Fiber.join(inventory);
    const refreshed = Option.getOrThrow(yield* directory.getBinding(availableThread));
    const refreshedHeartbeat = (refreshed.runtimePayload as Record<string, unknown>)
      .runtimeOwnerHeartbeatAt;
    yield* Deferred.succeed(releaseStop, undefined);
    yield* Fiber.join(stop);

    assert.isTrue(Option.isSome(observed), "inventory timed out behind Stop");
    assert.sameMembers(
      Option.getOrThrow(observed).map((session) => session.threadId),
      threadIds,
    );
    assert.isString(initialHeartbeat);
    assert.isString(refreshedHeartbeat);
    assert.isAbove(Date.parse(String(refreshedHeartbeat)), Date.parse(String(initialHeartbeat)));
  }).pipe(Effect.provide(fixture.layer));
});

for (const terminalBoundary of ["reload", "stop"] as const) {
  it.effect(
    `ProviderService does not resurrect ${terminalBoundary} from a delayed heartbeat`,
    () => {
      const fixture = makeReloadableProviderServiceFixture();
      return Effect.gen(function* () {
        const provider = yield* ProviderService;
        const directory = yield* ProviderSessionDirectory;
        const ownerSourceId = asThreadId(`heartbeat-owner-${terminalBoundary}`);
        yield* fixture.start(ownerSourceId);
        const owned = Option.getOrThrow(yield* directory.getBinding(ownerSourceId));
        const threadId = asThreadId(`heartbeat-terminal-${terminalBoundary}`);
        const turnId = asTurnId(`heartbeat-turn-${terminalBoundary}`);
        // A just-discovered running adapter has no heartbeat cache entry yet.
        // Copy only this test runtime's lease to model event-persisted ownership.
        yield* fixture.codex.startSession({
          provider: CODEX_DRIVER,
          providerInstanceId: codexInstanceId,
          threadId,
          runtimeMode: "full-access",
        });
        fixture.codex.updateSession(threadId, (session) => ({
          ...session,
          status: "running",
          activeTurnId: turnId,
        }));
        yield* directory.upsert({
          threadId,
          provider: CODEX_DRIVER,
          providerInstanceId: codexInstanceId,
          status: "running",
          runtimePayload: {
            ...(owned.runtimePayload as Record<string, unknown>),
            activeTurnId: turnId,
          },
        });
        const staleSessions = yield* fixture.codex.listSessions();
        const inventoryStarted = yield* Deferred.make<void>();
        const releaseInventory = yield* Deferred.make<void>();
        fixture.codex.listSessions.mockImplementationOnce(() =>
          Deferred.succeed(inventoryStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseInventory)),
            Effect.as(staleSessions),
          ),
        );
        const inventory = yield* provider.listSessions().pipe(Effect.forkChild);
        yield* Deferred.await(inventoryStarted);
        if (terminalBoundary === "reload") {
          yield* fixture.codex.stopAll();
          yield* fixture.replace(fixture.replacement.adapter);
          yield* advanceTestClock(1);
        } else {
          yield* provider.stopSession({ threadId });
        }
        assert.equal(Option.getOrThrow(yield* directory.getBinding(threadId)).status, "stopped");
        yield* Deferred.succeed(releaseInventory, undefined);
        yield* Fiber.join(inventory);
        const final = Option.getOrThrow(yield* directory.getBinding(threadId));
        assert.equal(final.status, "stopped");
        assert.equal((final.runtimePayload as Record<string, unknown>).activeTurnId, null);
      }).pipe(Effect.provide(fixture.layer));
    },
  );
}

for (const boundary of [
  "replacement generation",
  "omitted generation",
  "different owner PID",
  "different owner start",
] as const) {
  it.effect(
    `ProviderService drops a delayed heartbeat for ${boundary} even when account and turn still match`,
    () => {
      const fixture = makeReloadableProviderServiceFixture();
      return Effect.gen(function* () {
        const provider = yield* ProviderService;
        const directory = yield* ProviderSessionDirectory;
        const ownerSource = asThreadId(`heartbeat-native-owner-source-${boundary}`);
        yield* fixture.start(ownerSource);
        const localOwner = Option.getOrThrow(yield* directory.getBinding(ownerSource));
        const threadId = asThreadId(`heartbeat-native-replacement-${boundary}`);
        const turnId = asTurnId("same-turn-id-in-stale-sample");
        const previous = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000084");
        const replacement = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000085");
        yield* fixture.codex.startSession({
          provider: CODEX_DRIVER,
          providerInstanceId: codexInstanceId,
          threadId,
          runtimeMode: "full-access",
        });
        fixture.codex.updateSession(threadId, (session) => ({
          ...session,
          status: "running",
          activeTurnId: turnId,
          ...(boundary === "omitted generation" ? {} : { subagentRuntimeId: previous }),
        }));
        yield* directory.upsert({
          threadId,
          provider: CODEX_DRIVER,
          providerInstanceId: codexInstanceId,
          status: "running",
          runtimePayload: {
            ...(localOwner.runtimePayload as Record<string, unknown>),
            activeTurnId: turnId,
            subagentRuntimeId: boundary === "omitted generation" ? null : previous,
          },
        });
        const sampled = yield* fixture.codex.listSessions();
        const reached = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined).pipe(Effect.asVoid));
        fixture.codex.listSessions.mockImplementationOnce(() =>
          Deferred.succeed(reached, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as(sampled),
          ),
        );
        const inventory = yield* provider.listSessions().pipe(Effect.forkChild);
        yield* Deferred.await(reached);
        const localPayload = localOwner.runtimePayload as Record<string, unknown>;
        yield* directory.upsert({
          threadId,
          provider: CODEX_DRIVER,
          providerInstanceId: codexInstanceId,
          status: "running",
          runtimePayload: {
            ...localPayload,
            activeTurnId: turnId,
            subagentRuntimeId:
              boundary === "replacement generation" || boundary === "omitted generation"
                ? replacement
                : previous,
            ...(boundary === "different owner PID"
              ? { runtimeOwnerPid: Number(localPayload.runtimeOwnerPid) + 1 }
              : {}),
            ...(boundary === "different owner start"
              ? { runtimeOwnerStartedAt: "2026-01-01T00:00:01.000Z" }
              : {}),
          },
        });
        const beforeRelease = Option.getOrThrow(yield* directory.getBinding(threadId));
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(inventory);
        // Missing historical generation is uncertainty, never permission to
        // backfill a known replacement with an older/missing native identity.
        assert.deepEqual(Option.getOrThrow(yield* directory.getBinding(threadId)), beforeRelease);
        assert.equal(fixture.codex.sendTurn.mock.calls.length, 1);
        assert.equal(fixture.replacement.startSession.mock.calls.length, 0);
        assert.equal(fixture.replacement.stopSession.mock.calls.length, 0);
      }).pipe(Effect.provide(fixture.layer));
    },
  );
}

const hasMetricSnapshot = (
  snapshots: ReadonlyArray<Metric.Metric.Snapshot>,
  id: string,
  attributes: Readonly<Record<string, string>>,
) =>
  snapshots.some(
    (snapshot) =>
      snapshot.id === id &&
      Object.entries(attributes).every(([key, value]) => snapshot.attributes?.[key] === value),
  );

function makeProviderServiceLayer() {
  const codex = makeFakeCodexAdapter();
  const claude = makeFakeCodexAdapter(CLAUDE_AGENT_DRIVER);
  const testDriver = makeFakeCodexAdapter(TEST_DRIVER);
  const registry = makeAdapterRegistryMock({
    [ProviderDriverKind.make("codex")]: codex.adapter,
    [ProviderDriverKind.make("claudeAgent")]: claude.adapter,
    [TEST_DRIVER]: testDriver.adapter,
  });
  const modelInventory = new Map<ProviderInstanceId, ReadonlyArray<ServerProviderModel>>();
  const registryWithModels = {
    ...registry,
    getModels: (instanceId: ProviderInstanceId) =>
      registry.getByInstance(instanceId).pipe(Effect.as(modelInventory.get(instanceId) ?? [])),
  };

  const providerAdapterLayer = Layer.succeed(ProviderAdapterRegistry, registryWithModels);
  const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
    Layer.provide(SqlitePersistenceTest),
  );
  const directoryLayer = ProviderSessionDirectoryLive.pipe(Layer.provide(runtimeRepositoryLayer));

  let resetRepository:
    | (() => Effect.Effect<void, ProviderSessionRuntimeRepositoryError>)
    | undefined;
  const testLayer = Layer.mergeAll(
    makeProviderServiceLive().pipe(
      Layer.provide(providerAdapterLayer),
      Layer.provide(directoryLayer),
      Layer.provide(defaultServerSettingsLayer),
      Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
    ),
    directoryLayer,

    runtimeRepositoryLayer,
    // Expose the same memoized in-memory SQL client so history-provenance
    // tests can create the projection-thread parent required by migration 64's
    // fail-closed foreign-key fence.
    SqlitePersistenceTest,
    NodeServices.layer,
  ).pipe(
    Layer.tap((context) =>
      Effect.sync(() => {
        const repository = Context.get(context, ProviderSessionRuntimeRepository);
        resetRepository = () =>
          repository
            .list()
            .pipe(
              Effect.flatMap((entries) =>
                Effect.forEach(
                  entries,
                  (entry) => repository.deleteByThreadId({ threadId: entry.threadId }),
                  { discard: true },
                ),
              ),
            );
      }),
    ),
  );
  const layer = it.layer(testLayer);
  const reset = async () => {
    modelInventory.clear();
    await Effect.runPromise(
      Effect.all([codex.stopAll(), claude.stopAll(), testDriver.stopAll()], { discard: true }),
    );
    if (resetRepository) {
      await Effect.runPromise(resetRepository());
    }
    vi.clearAllMocks();
  };

  return {
    codex,
    claude,
    testDriver,
    layer,
    reset,
    modelInventory,
  };
}

const imageValidation = makeProviderServiceLayer();
const phasedRecovery = makeProviderServiceLayer();
phasedRecovery.layer("ProviderService phased recovery ownership", (it) => {
  beforeEach(async () => {
    await phasedRecovery.reset();
    Object.assign(phasedRecovery.codex.adapter.capabilities, {
      codexPhasedFailedRootRecovery: true,
    });
  });

  for (const control of ["stop", "hard delete"] as const) {
    it.effect(
      `retires pending private preparation on ${control} even without native session inventory`,
      () =>
        Effect.gen(function* () {
          const provider = yield* ProviderService;
          const directory = yield* ProviderSessionDirectory;
          const threadId = asThreadId(`pending-private-preparation-${control}`);
          yield* provider.startSession(threadId, {
            threadId,
            provider: CODEX_DRIVER,
            providerInstanceId: codexInstanceId,
            runtimeMode: "full-access",
          });
          // Model the real cold-preparation interval after old-owner retirement
          // and before a new native session exists. Its adapter still owns the
          // private preparation and must receive cancellation.
          yield* phasedRecovery.codex.stopAll();
          phasedRecovery.codex.stopSession.mockClear();
          assert.equal(yield* phasedRecovery.codex.hasSession(threadId), false);
          if (control === "stop") yield* provider.stopSession({ threadId });
          else yield* provider.quiesceThreadForHardDelete({ threadId });
          assert.equal(phasedRecovery.codex.stopSession.mock.calls.length, 1);
          assert.equal(phasedRecovery.codex.startSession.mock.calls.length, 1);
          if (control === "stop")
            assert.equal(
              Option.getOrThrow(yield* directory.getBinding(threadId)).status,
              "stopped",
            );
          else {
            const rejected = yield* Effect.exit(
              provider.startSession(threadId, {
                threadId,
                provider: CODEX_DRIVER,
                providerInstanceId: codexInstanceId,
                runtimeMode: "full-access",
              }),
            );
            assert.equal(Exit.isFailure(rejected), true);
            assert.equal(phasedRecovery.codex.startSession.mock.calls.length, 1);
          }
        }),
    );
  }

  it.effect("keeps malformed private payloads and accessor causes out of local errors", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("opaque-private-schema-boundary");
      const canary = "private-provider-schema-canary-never-observable";
      const malformedLookup = {
        threadId,
        attemptId: "opaque-private-attempt",
        requestCommitment: canary,
      };
      const operations = [
        () =>
          provider.prepareFailedRootRecovery!({
            attemptId: "opaque-private-attempt",
            preparationSequence: 0,
            request: { threadId, input: { canary } },
          } as never),
        () => provider.readFailedRootRecovery!(malformedLookup as never),
        () => provider.cancelFailedRootRecovery!(malformedLookup as never),
        () =>
          provider.sendTurn({
            threadId,
            input: canary,
            preparedFailedRootRecovery: {
              attemptId: "opaque-private-attempt",
              preparationSequence: 0,
              requestCommitment: "a".repeat(64),
              permit: canary,
            },
          } as never),
        () =>
          provider.prepareFailedRootRecovery!({
            attemptId: "opaque-private-attempt",
            preparationSequence: 0,
            get request() {
              throw new Error(canary);
            },
          } as never),
        () =>
          provider.readFailedRootRecovery!({
            ...malformedLookup,
            get threadId() {
              throw new Error(canary);
            },
          } as never),
        () =>
          provider.cancelFailedRootRecovery!({
            ...malformedLookup,
            get threadId() {
              throw new Error(canary);
            },
          } as never),
        () =>
          provider.sendTurn({
            preparedFailedRootRecovery: {},
            get threadId() {
              throw new Error(canary);
            },
          } as never),
      ];
      for (const operation of operations) {
        const rejected = yield* Effect.exit(Effect.suspend(operation));
        assert.equal(Exit.isFailure(rejected), true);
        if (Exit.isFailure(rejected)) {
          const failure = Cause.findErrorOption(rejected.cause);
          assert.equal(Option.isSome(failure), true);
          if (Option.isSome(failure)) {
            assert.instanceOf(failure.value, ProviderValidationError);
            assert.equal(Object.hasOwn(failure.value, "cause"), false);
          }
          assert.notInclude(Cause.pretty(rejected.cause), canary);
        }
      }
      assert.equal(phasedRecovery.codex.startSession.mock.calls.length, 0);
      assert.equal(phasedRecovery.codex.sendTurn.mock.calls.length, 0);
      assert.equal(phasedRecovery.codex.stopSession.mock.calls.length, 0);
    }),
  );
});

it.effect(
  "ProviderService retires only the previous account's hidden preparation before opening a replacement",
  () =>
    Effect.gen(function* () {
      const first = makeFakeCodexAdapter();
      const second = makeFakeCodexAdapter();
      Object.assign(first.adapter.capabilities, { codexPhasedFailedRootRecovery: true });
      const secondInstanceId = ProviderInstanceId.make("codex-private-preparation-replacement");
      const base = makeAdapterRegistryMock({ [CODEX_DRIVER]: first.adapter });
      const registry: ProviderAdapterRegistryShape = {
        ...base,
        getByInstance: (instanceId) =>
          instanceId === secondInstanceId
            ? Effect.succeed(second.adapter)
            : base.getByInstance(instanceId),
        getInstanceInfo: (instanceId) =>
          instanceId === secondInstanceId
            ? base.getInstanceInfo(codexInstanceId).pipe(
                Effect.map((info) => ({
                  ...info,
                  instanceId,
                  continuationIdentity: {
                    driverKind: CODEX_DRIVER,
                    continuationKey: `synthetic-preparation-owner:${instanceId}`,
                  },
                })),
              )
            : base.getInstanceInfo(instanceId),
        listInstances: () => Effect.succeed([codexInstanceId, secondInstanceId]),
      };
      const repositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
        Layer.provide(SqlitePersistenceTest),
      );
      const directoryLayer = ProviderSessionDirectoryLive.pipe(Layer.provide(repositoryLayer));
      const layer = Layer.mergeAll(
        directoryLayer,
        makeProviderServiceLive().pipe(
          Layer.provide(Layer.succeed(ProviderAdapterRegistry, registry)),
          Layer.provide(directoryLayer),
          Layer.provide(defaultServerSettingsLayer),
          Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
        ),
      );
      yield* Effect.gen(function* () {
        const provider = yield* ProviderService;
        const directory = yield* ProviderSessionDirectory;
        const threadId = asThreadId("hidden-preparation-provider-switch");
        const siblingId = asThreadId("other-chat-must-remain-running");
        const start = (target: ThreadId, providerInstanceId: ProviderInstanceId) =>
          provider.startSession(target, {
            threadId: target,
            provider: CODEX_DRIVER,
            providerInstanceId,
            runtimeMode: "full-access",
          });
        yield* start(threadId, codexInstanceId);
        yield* start(siblingId, codexInstanceId);
        // Remove only the target native inventory; its private preparation remains
        // represented by the held exact stop below. The sibling is a live control.
        yield* first.stopSession(threadId);
        first.stopSession.mockClear();
        second.stopSession.mockClear();
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined).pipe(Effect.asVoid));
        let preparationPending = true;
        const originalStop = first.stopSession.getMockImplementation()!;
        first.stopSession.mockImplementation((target) =>
          originalStop(target).pipe(
            Effect.andThen(
              target === threadId
                ? Deferred.succeed(entered, undefined).pipe(
                    Effect.andThen(Deferred.await(release)),
                    Effect.tap(() =>
                      Effect.sync(() => {
                        preparationPending = false;
                      }),
                    ),
                  )
                : Effect.void,
            ),
          ),
        );
        const originalStart = second.startSession.getMockImplementation()!;
        second.startSession.mockImplementation((input) =>
          Effect.sync(() => {
            assert.equal(preparationPending, false);
          }).pipe(Effect.andThen(originalStart(input))),
        );
        const replacing = yield* start(threadId, secondInstanceId).pipe(Effect.forkChild);
        yield* Deferred.await(entered);
        assert.equal(second.startSession.mock.calls.length, 0);
        assert.equal(yield* first.hasSession(siblingId), true);
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(replacing);
        assert.equal(first.stopSession.mock.calls.length, 1);
        assert.equal(first.stopSession.mock.calls[0]![0], threadId);
        assert.equal(second.stopSession.mock.calls.length, 0);
        assert.equal(second.startSession.mock.calls.length, 1);
        assert.equal(yield* second.hasSession(threadId), true);
        assert.equal(yield* first.hasSession(siblingId), true);
        assert.equal(
          Option.getOrThrow(yield* directory.getBinding(threadId)).providerInstanceId,
          secondInstanceId,
        );
      }).pipe(Effect.provide(layer));
    }),
);
const policyContinuation = makeProviderServiceLayer();
policyContinuation.layer("ProviderService exact existing subagent policy continuation", (it) => {
  beforeEach(async () => {
    await policyContinuation.reset();
    Object.assign(policyContinuation.codex.adapter.capabilities, {
      subagentPolicyContinuation: true,
    });
  });
  const threadId = asThreadId("policy-continuation");
  const expected = {
    threadId,
    providerInstanceId: codexInstanceId,
    subagentRuntimeId: SubagentRuntimeId.make("00000000-0000-4000-8000-000000000016"),
    maxConcurrentSubagents: 16,
  };
  const seed = Effect.gen(function* () {
    const provider = yield* ProviderService;
    yield* provider.startSession(threadId, {
      threadId,
      provider: CODEX_DRIVER,
      providerInstanceId: codexInstanceId,
      runtimeMode: "full-access",
      maxConcurrentSubagents: 16,
    });
    policyContinuation.codex.updateSession(threadId, (session) => ({
      ...session,
      subagentRuntimeId: expected.subagentRuntimeId,
    }));
    return provider;
  });
  it.effect(
    "keeps unchanged-policy send and active-turn fallback pinned to the same native process",
    () =>
      Effect.gen(function* () {
        const provider = yield* seed;
        yield* provider.sendTurn({
          threadId,
          input: "Synthetic next turn",
          expectedSubagentPolicySession: expected,
        });
        assert.deepEqual(
          policyContinuation.codex.sendTurn.mock.calls[0]?.[0].expectedSubagentPolicySession,
          expected,
        );
        policyContinuation.codex.updateSession(threadId, (session) => ({
          ...session,
          status: "running",
          activeTurnId: asTurnId("active-native-root"),
        }));
        yield* provider.sendTurn({
          threadId,
          input: "Synthetic active follow-up",
          expectedSubagentPolicySession: expected,
        });
        assert.deepEqual(
          policyContinuation.codex.steerTurn.mock.calls[0]?.[0].expectedSubagentPolicySession,
          expected,
        );
        yield* provider.steerTurn({
          threadId,
          expectedTurnId: asTurnId("active-native-root"),
          input: "Synthetic direct steer",
          expectedSubagentPolicySession: expected,
        });
        assert.deepEqual(
          policyContinuation.codex.steerTurn.mock.calls[1]?.[0].expectedSubagentPolicySession,
          expected,
        );
        assert.equal(policyContinuation.codex.startSession.mock.calls.length, 1);
        assert.equal(policyContinuation.codex.sendTurn.mock.calls.length, 1);
        assert.equal(policyContinuation.codex.steerTurn.mock.calls.length, 2);
      }),
  );
  it.effect(
    "refuses missing native inventory without recovering its durable binding for send or steer",
    () =>
      Effect.gen(function* () {
        const provider = yield* seed;
        yield* policyContinuation.codex.stopAll();
        for (const operation of [
          provider.sendTurn({
            threadId,
            input: "Synthetic send",
            expectedSubagentPolicySession: expected,
          }),
          provider.steerTurn({
            threadId,
            expectedTurnId: asTurnId("active-native-root"),
            input: "Synthetic steer",
            expectedSubagentPolicySession: expected,
          }),
        ])
          assert.equal(Exit.isFailure(yield* Effect.exit(operation)), true);
        assert.equal(policyContinuation.codex.startSession.mock.calls.length, 1);
        assert.equal(policyContinuation.codex.sendTurn.mock.calls.length, 0);
        assert.equal(policyContinuation.codex.steerTurn.mock.calls.length, 0);
      }),
  );
  it.effect("refuses older owners and every changed tuple coordinate before delivery", () =>
    Effect.gen(function* () {
      const provider = yield* seed;
      const invalidTuples = [
        { ...expected, threadId: asThreadId("different-thread") },
        { ...expected, providerInstanceId: ProviderInstanceId.make("different-account") },
        {
          ...expected,
          subagentRuntimeId: SubagentRuntimeId.make("00000000-0000-4000-8000-000000000017"),
        },
        { ...expected, maxConcurrentSubagents: 17 },
      ];
      for (const expectedSubagentPolicySession of invalidTuples) {
        assert.equal(
          Exit.isFailure(
            yield* Effect.exit(
              provider.sendTurn({
                threadId,
                input: "Synthetic send",
                expectedSubagentPolicySession,
              }),
            ),
          ),
          true,
        );
        assert.equal(
          Exit.isFailure(
            yield* Effect.exit(
              provider.steerTurn({
                threadId,
                expectedTurnId: asTurnId("active-native-root"),
                input: "Synthetic steer",
                expectedSubagentPolicySession,
              }),
            ),
          ),
          true,
        );
      }
      Object.assign(policyContinuation.codex.adapter.capabilities, {
        subagentPolicyContinuation: undefined,
      });
      assert.equal(
        Exit.isFailure(
          yield* Effect.exit(
            provider.sendTurn({
              threadId,
              input: "Synthetic legacy-owner send",
              expectedSubagentPolicySession: expected,
            }),
          ),
        ),
        true,
      );
      assert.equal(
        Exit.isFailure(
          yield* Effect.exit(
            provider.steerTurn({
              threadId,
              expectedTurnId: asTurnId("active-native-root"),
              input: "Synthetic legacy-owner steer",
              expectedSubagentPolicySession: expected,
            }),
          ),
        ),
        true,
      );
      assert.equal(policyContinuation.codex.startSession.mock.calls.length, 1);
      assert.equal(policyContinuation.codex.sendTurn.mock.calls.length, 0);
      assert.equal(policyContinuation.codex.steerTurn.mock.calls.length, 0);
    }),
  );
});
const taskControlValidation = makeProviderServiceLayer();
taskControlValidation.layer("ProviderService durable task controls", (it) => {
  beforeEach(taskControlValidation.reset);
  const input = (suffix: string): ProviderTaskControlInput => ({
    threadId: asThreadId(`task-control-${suffix}`),
    turnId: asTurnId("original-turn"),
    providerInstanceId: claudeAgentInstanceId,
    runtimeId: SubagentRuntimeId.make("10000000-0000-4000-8000-000000000001"),
    taskId: "child",
    taskGeneration: "00000000-0000-4000-8000-000000000001",
    action: "stop",
  });
  it.effect(
    "rejects account changes and closed sessions without recovery; deduplicates matching actions",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService;
        const action = input("binding");
        yield* provider.startSession(action.threadId, {
          threadId: action.threadId,
          provider: CLAUDE_AGENT_DRIVER,
          providerInstanceId: claudeAgentInstanceId,
          runtimeMode: "approval-required",
        });
        assert.equal(
          (yield* provider.controlTask!({ ...action, providerInstanceId: codexInstanceId }).pipe(
            Effect.result,
          ))._tag,
          "Failure",
        );
        assert.equal(taskControlValidation.claude.controlTask.mock.calls.length, 0);
        assert.deepEqual(yield* provider.controlTask!(action), { status: "accepted" });
        assert.deepEqual(yield* provider.controlTask!(action), { status: "accepted" });
        assert.equal(taskControlValidation.claude.controlTask.mock.calls.length, 1);
        yield* provider.stopSession({ threadId: action.threadId });
        assert.equal(
          (yield* provider.controlTask!({ ...action, action: "background" }).pipe(Effect.result))
            ._tag,
          "Failure",
        );
        assert.equal(taskControlValidation.claude.startSession.mock.calls.length, 1);
      }),
  );
  it.effect(
    "bounds hanging native control and durably refuses replay after an ambiguous outcome",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService;
        const action = input("timeout");
        const entered = yield* Deferred.make<void>();
        taskControlValidation.claude.controlTask.mockImplementation(() =>
          Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
        );
        yield* provider.startSession(action.threadId, {
          threadId: action.threadId,
          provider: CLAUDE_AGENT_DRIVER,
          providerInstanceId: claudeAgentInstanceId,
          runtimeMode: "approval-required",
        });
        const pending = yield* provider.controlTask!(action).pipe(Effect.forkChild);
        yield* Deferred.await(entered);
        yield* TestClock.adjust("15 seconds");
        assert.deepEqual(yield* Fiber.join(pending), { status: "unknown" });
        assert.deepEqual(yield* provider.controlTask!(action), { status: "unknown" });
        assert.equal(taskControlValidation.claude.controlTask.mock.calls.length, 1);
        assert.equal(taskControlValidation.claude.interruptTurn.mock.calls.length, 0);
      }),
  );
});
imageValidation.layer("ProviderService image modality validation", (it) => {
  beforeEach(imageValidation.reset);
  const imageAttachment = {
    type: "image" as const,
    id: "uploaded-image",
    name: "image.png",
    mimeType: "image/png",
    sizeBytes: 10,
  };
  it.effect("rechecks provider binding and live idle state for manual compaction", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("compact-service");
      yield* provider.startSession(threadId, {
        threadId,
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        runtimeMode: "full-access",
      });
      const input = {
        threadId,
        providerInstanceId: codexInstanceId,
        operationId: CommandId.make("cmd-service-compact"),
      };
      yield* provider.compactThread!(input);
      assert.equal(imageValidation.codex.compactThread.mock.calls.length, 1);
      const wrong = yield* Effect.exit(
        provider.compactThread!({
          ...input,
          providerInstanceId: ProviderInstanceId.make("other-codex"),
        }),
      );
      assert.equal(Exit.isFailure(wrong), true);
      imageValidation.codex.updateSession(threadId, (session) => ({
        ...session,
        status: "running",
        activeTurnId: TurnId.make("live-turn"),
      }));
      const busy = yield* Effect.exit(provider.compactThread!(input));
      assert.equal(Exit.isFailure(busy), true);
      assert.equal(imageValidation.codex.compactThread.mock.calls.length, 1);
    }),
  );

  it.effect("rejects a known text-only selected model before provider submission", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("image-text-only");
      yield* provider.startSession(threadId, {
        threadId,
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        runtimeMode: "full-access",
      });
      imageValidation.modelInventory.set(codexInstanceId, [
        {
          slug: "text-model",
          name: "Text",
          isCustom: false,
          capabilities: { inputModalities: ["text"] },
        },
      ]);
      const attachments = [imageAttachment];
      const result = yield* provider
        .sendTurn({
          threadId,
          modelSelection: createModelSelection(codexInstanceId, "text-model"),
          input: "Read this",
          attachments,
        })
        .pipe(Effect.exit);
      assert.equal(result._tag, "Failure");
      assert.equal(imageValidation.codex.sendTurn.mock.calls.length, 0);
      assert.deepEqual(attachments, [imageAttachment]);
    }),
  );
  it.effect("uses the active model for both steer paths, not a future picker selection", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("image-active-text");
      yield* provider.startSession(threadId, {
        threadId,
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        runtimeMode: "full-access",
      });
      imageValidation.codex.updateSession(threadId, (current) => ({
        ...current,
        status: "running",
        model: "gpt-5.3-codex-spark",
        activeTurnId: asTurnId("active"),
      }));
      const fallback = yield* provider
        .sendTurn({
          threadId,
          modelSelection: createModelSelection(codexInstanceId, "gpt-6-astra"),
          input: "Read this",
          attachments: [imageAttachment],
        })
        .pipe(Effect.exit);
      assert.equal(fallback._tag, "Failure");
      const steer = yield* provider
        .steerTurn({
          threadId,
          expectedTurnId: asTurnId("active"),
          input: "Read this",
          attachments: [imageAttachment],
        })
        .pipe(Effect.exit);
      assert.equal(steer._tag, "Failure");
      assert.equal(imageValidation.codex.sendTurn.mock.calls.length, 0);
      assert.equal(imageValidation.codex.steerTurn.mock.calls.length, 0);
    }),
  );
  it.effect(
    "keeps per-instance model inventories isolated and forwards supported images unchanged",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService;
        const threadId = asThreadId("image-per-instance");
        yield* provider.startSession(threadId, {
          threadId,
          provider: CLAUDE_AGENT_DRIVER,
          providerInstanceId: claudeAgentInstanceId,
          runtimeMode: "full-access",
        });
        imageValidation.modelInventory.set(codexInstanceId, [
          {
            slug: "same-model",
            name: "Text",
            isCustom: false,
            capabilities: { inputModalities: ["text"] },
          },
        ]);
        imageValidation.modelInventory.set(claudeAgentInstanceId, [
          {
            slug: "same-model",
            name: "Vision",
            isCustom: false,
            capabilities: { inputModalities: ["text", "image"] },
          },
        ]);
        yield* provider.sendTurn({
          threadId,
          modelSelection: createModelSelection(claudeAgentInstanceId, "same-model"),
          input: "Read this",
          attachments: [imageAttachment],
        });
        assert.deepEqual(imageValidation.claude.sendTurn.mock.calls[0]?.[0].attachments, [
          imageAttachment,
        ]);
        assert.equal(imageValidation.codex.sendTurn.mock.calls.length, 0);
      }),
  );
  it.effect("retains compatibility for unknown models and does not gate ordinary files", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("image-compatibility");
      yield* provider.startSession(threadId, {
        threadId,
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        runtimeMode: "full-access",
      });
      yield* provider.sendTurn({
        threadId,
        modelSelection: createModelSelection(codexInstanceId, "unknown-model"),
        attachments: [imageAttachment],
      });
      yield* provider.sendTurn({
        threadId,
        modelSelection: createModelSelection(codexInstanceId, "gpt-5.3-codex-spark"),
        attachments: [
          {
            type: "file",
            id: "uploaded-file",
            name: "data.bin",
            mimeType: "application/octet-stream",
            sizeBytes: 1,
          },
        ],
      });
      assert.equal(imageValidation.codex.sendTurn.mock.calls.length, 2);
    }),
  );

  it.effect("does not infer a completed-root pin for an explicit no-fallback image send", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("image-no-fallback-newer-root-proof");
      const newerRootTurnId = asTurnId("turn-newer-root-image-check");
      yield* provider.startSession(threadId, {
        threadId,
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        runtimeMode: "full-access",
      });
      imageValidation.codex.updateSession(threadId, (session) => ({
        ...session,
        status: "running",
        activeTurnId: newerRootTurnId,
        resumeCursor: { threadId: "native-newer-root-image-check" },
        codexRootTurnCompletion: {
          turnId: newerRootTurnId,
          providerThreadId: "native-newer-root-image-check",
          observedAt: "2026-01-01T00:00:03.000Z",
        },
      }));

      // Image validation forces a live inventory read even with fallback off.
      // Discovering a newer completed root during that read must not expand
      // the original caller's authority to start after that root.
      yield* provider.sendTurn({
        threadId,
        allowActiveTurnSteerFallback: false,
        modelSelection: createModelSelection(codexInstanceId, "unknown-model"),
        attachments: [imageAttachment],
      });

      assert.equal(imageValidation.codex.steerTurn.mock.calls.length, 0);
      assert.equal(imageValidation.codex.sendTurn.mock.calls.length, 1);
      assert.equal(
        imageValidation.codex.sendTurn.mock.calls[0]?.[0].expectedCompletedRootTurnId,
        undefined,
      );
    }),
  );
});

it.effect("ProviderServiceLive catches stopAll failures during shutdown", () =>
  Effect.gen(function* () {
    const codex = makeFakeCodexAdapter();
    codex.stopAll.mockImplementation(() =>
      Effect.fail(
        new ProviderAdapterRequestError({
          provider: String(CODEX_DRIVER),
          method: "stopAll",
          detail: "simulated stopAll failure",
        }),
      ),
    );
    const registry = makeAdapterRegistryMock({
      [CODEX_DRIVER]: codex.adapter,
    });
    const providerAdapterLayer = Layer.succeed(ProviderAdapterRegistry, registry);
    const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
      Layer.provide(SqlitePersistenceTest),
    );
    const directoryLayer = ProviderSessionDirectoryLive.pipe(Layer.provide(runtimeRepositoryLayer));
    const providerLayer = Layer.mergeAll(
      makeProviderServiceLive().pipe(
        Layer.provide(providerAdapterLayer),
        Layer.provide(directoryLayer),
        Layer.provide(defaultServerSettingsLayer),
        Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
      ),
      directoryLayer,
      runtimeRepositoryLayer,
    );
    const scope = yield* Scope.make();
    const runtimeServices = yield* Layer.build(providerLayer).pipe(Scope.provide(scope));

    yield* Effect.gen(function* () {
      yield* ProviderService;
    }).pipe(Effect.provide(runtimeServices));
    const closeExit = yield* Scope.close(scope, Exit.void).pipe(Effect.exit);

    assert.equal(Exit.isSuccess(closeExit), true);
    assert.equal(codex.stopAll.mock.calls.length, 1);
  }),
);

it.effect("ProviderServiceLive persists stopped runtime state before adapter stopAll", () =>
  Effect.gen(function* () {
    const codex = makeFakeCodexAdapter();
    codex.stopAll.mockImplementation(() =>
      Effect.fail(
        new ProviderAdapterRequestError({
          provider: String(CODEX_DRIVER),
          method: "stopAll",
          detail: "simulated stopAll failure",
        }),
      ),
    );
    const registry = makeAdapterRegistryMock({
      [CODEX_DRIVER]: codex.adapter,
    });
    const providerServiceLayer = makeProviderServiceLive().pipe(
      Layer.provide(Layer.succeed(ProviderAdapterRegistry, registry)),
      Layer.provide(defaultServerSettingsLayer),
      Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
    );
    const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
      Layer.provide(SqlitePersistenceTest),
    );
    const directoryLayer = ProviderSessionDirectoryLive.pipe(
      Layer.provideMerge(runtimeRepositoryLayer),
    );
    const threadId = asThreadId("thread-stopall-before-adapter-failure");

    yield* Effect.gen(function* () {
      const scope = yield* Scope.make();
      const runtimeServices = yield* Layer.build(providerServiceLayer).pipe(Scope.provide(scope));

      yield* Effect.gen(function* () {
        const provider = yield* ProviderService;
        const session = yield* provider.startSession(threadId, {
          provider: CODEX_DRIVER,
          providerInstanceId: codexInstanceId,
          threadId,
          runtimeMode: "full-access",
        });
        yield* provider.sendTurn({
          threadId: session.threadId,
          input: "before shutdown",
          attachments: [],
        });
      }).pipe(Effect.provide(runtimeServices));

      const closeExit = yield* Scope.close(scope, Exit.void).pipe(Effect.exit);
      assert.equal(Exit.isSuccess(closeExit), true);

      const repository = yield* ProviderSessionRuntimeRepository;
      const persisted = yield* repository.getByThreadId({ threadId });
      assert.equal(Option.isSome(persisted), true);
      if (Option.isNone(persisted)) {
        return;
      }

      assert.equal(persisted.value.status, "stopped");
      const runtimePayload = persisted.value.runtimePayload as Record<string, unknown>;
      assert.equal(runtimePayload.activeTurnId, null);
      assert.equal(runtimePayload.lastRuntimeEvent, "provider.stopAll");
    }).pipe(Effect.provide(directoryLayer));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ProviderServiceLive stopAll cannot recreate a concurrently retired binding", () =>
  Effect.gen(function* () {
    const codex = makeFakeCodexAdapter();
    const registry = makeAdapterRegistryMock({
      [CODEX_DRIVER]: codex.adapter,
    });
    const providerServiceLayer = makeProviderServiceLive().pipe(
      Layer.provide(Layer.succeed(ProviderAdapterRegistry, registry)),
      Layer.provide(defaultServerSettingsLayer),
      Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
    );
    const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
      Layer.provide(SqlitePersistenceTest),
    );
    const directoryLayer = ProviderSessionDirectoryLive.pipe(
      Layer.provideMerge(runtimeRepositoryLayer),
    );
    const threadId = asThreadId("thread-stopall-hard-delete-race");

    yield* Effect.gen(function* () {
      const scope = yield* Scope.make();
      const runtimeServices = yield* Layer.build(providerServiceLayer).pipe(Scope.provide(scope));
      const directory = yield* ProviderSessionDirectory;
      const provider = yield* Effect.gen(function* () {
        const svc = yield* ProviderService;
        yield* svc.startSession(threadId, {
          provider: CODEX_DRIVER,
          providerInstanceId: codexInstanceId,
          threadId,
          runtimeMode: "full-access",
        });
        return svc;
      }).pipe(Effect.provide(runtimeServices));

      const staleSessions = yield* codex.listSessions();
      const listStarted = yield* Deferred.make<void>();
      const releaseList = yield* Deferred.make<void>();
      codex.listSessions.mockImplementationOnce(() =>
        Deferred.succeed(listStarted, undefined).pipe(
          Effect.andThen(Deferred.await(releaseList)),
          Effect.as(staleSessions),
        ),
      );

      const closeFiber = yield* Scope.close(scope, Exit.void).pipe(Effect.forkChild);
      yield* Deferred.await(listStarted);
      yield* provider.quiesceThreadForHardDelete({ threadId });
      yield* directory.remove(threadId);
      yield* Deferred.succeed(releaseList, undefined);
      yield* Fiber.join(closeFiber);

      const repository = yield* ProviderSessionRuntimeRepository;
      const persisted = yield* repository.getByThreadId({ threadId });
      assert.isTrue(Option.isNone(persisted));
    }).pipe(Effect.provide(directoryLayer));
  }).pipe(Effect.provide(NodeServices.layer)),
);

const nativeFork = makeProviderServiceLayer();
nativeFork.layer("ProviderServiceLive native session forks", (it) => {
  beforeEach(nativeFork.reset);

  it.effect("persists an idempotent stopped target binding and discards it safely", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const directory = yield* ProviderSessionDirectory;
      const sourceThreadId = asThreadId("thread-fork-source");
      const targetThreadId = asThreadId("thread-fork-target");
      yield* provider.startSession(sourceThreadId, {
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        threadId: sourceThreadId,
        runtimeMode: "full-access",
        cwd: "/repo/native-fork",
        maxConcurrentSubagents: 3,
      });

      const request = {
        operationId: "cmd-native-fork",
        sourceVersion: 42,
        expectedCwd: "/repo/native-fork/.",
        sourceThreadId,
        targetThreadId,
        title: "Fork target",
      } as const;
      const mismatchedWorkspace = yield* provider
        .forkSession({ ...request, expectedCwd: "/repo/other-workspace" })
        .pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(mismatchedWorkspace));
      assert.equal(nativeFork.codex.forkSession.mock.calls.length, 0);
      const first = yield* provider.forkSession(request);
      const retry = yield* provider.forkSession(request);

      assert.deepEqual(retry, first);
      assert.equal(nativeFork.codex.forkSession.mock.calls.length, 1);

      const changedWorkspace = yield* provider
        .forkSession({ ...request, expectedCwd: "/repo/other-workspace" })
        .pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(changedWorkspace));
      const changedSource = yield* provider
        .forkSession({ ...request, sourceVersion: 43 })
        .pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(changedSource));
      assert.equal(nativeFork.codex.forkSession.mock.calls.length, 1);
      const binding = Option.getOrThrow(yield* directory.getBinding(targetThreadId));
      assert.equal(binding.status, "stopped");
      assert.equal(binding.providerInstanceId, codexInstanceId);
      assert.deepEqual(binding.resumeCursor, { opaque: "fork-thread-fork-target" });
      assert.deepInclude(binding.runtimePayload as Record<string, unknown>, {
        forkOperationId: "cmd-native-fork",
        forkedFromThreadId: sourceThreadId,
        cwd: "/repo/native-fork",
        maxConcurrentSubagents: 3,
      });

      const conflictingExit = yield* provider
        .forkSession({ ...request, operationId: "cmd-competing-fork" })
        .pipe(Effect.exit);
      assert.equal(Exit.isFailure(conflictingExit), true);
      assert.equal(nativeFork.codex.forkSession.mock.calls.length, 1);

      const forgedDiscard = yield* provider
        .discardSessionFork({ fork: { ...first, resumeCursor: { opaque: "unrelated-source" } } })
        .pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(forgedDiscard));
      assert.equal(nativeFork.codex.discardSessionFork.mock.calls.length, 0);
      yield* provider.discardSessionFork({ fork: first });
      assert.equal(nativeFork.codex.discardSessionFork.mock.calls.length, 1);
      assert.equal(Option.isNone(yield* directory.getBinding(targetThreadId)), true);
    }),
  );

  it.effect("rejects providers without a native fork contract", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const sourceThreadId = asThreadId("thread-unsupported-fork-source");
      yield* provider.startSession(sourceThreadId, {
        provider: TEST_DRIVER,
        providerInstanceId: ProviderInstanceId.make("testDriver"),
        threadId: sourceThreadId,
        runtimeMode: "full-access",
      });

      const exit = yield* provider
        .forkSession({
          operationId: "cmd-unsupported-fork",
          sourceThreadId,
          targetThreadId: asThreadId("thread-unsupported-fork-target"),
          title: "Unsupported fork",
        })
        .pipe(Effect.exit);
      assert.equal(Exit.isFailure(exit), true);
      assert.equal(nativeFork.testDriver.forkSession.mock.calls.length, 0);
    }),
  );

  it.effect("serializes competing target forks before allocating native context", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const sourceThreadId = asThreadId("thread-fork-race-source");
      const targetThreadId = asThreadId("thread-fork-race-target");
      yield* provider.startSession(sourceThreadId, {
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        threadId: sourceThreadId,
        runtimeMode: "full-access",
        cwd: "/repo/fork-race",
      });

      const firstStarted = yield* Deferred.make<void>();
      const releaseFirst = yield* Deferred.make<void>();
      nativeFork.codex.forkSession.mockImplementationOnce((input) =>
        Deferred.succeed(firstStarted, undefined).pipe(
          Effect.andThen(Deferred.await(releaseFirst)),
          Effect.as({
            operationId: input.operationId,
            sourceThreadId: input.sourceThreadId,
            targetThreadId: input.targetThreadId,
            provider: CODEX_DRIVER,
            providerInstanceId: codexInstanceId,
            runtimeMode: "full-access",
            cwd: "/repo/fork-race",
            resumeCursor: { opaque: "fork-race-target" },
          }),
        ),
      );

      const firstFiber = yield* provider
        .forkSession({
          operationId: "cmd-fork-race-first",
          sourceThreadId,
          targetThreadId,
          title: "First",
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(firstStarted);
      const competingFiber = yield* provider
        .forkSession({
          operationId: "cmd-fork-race-competing",
          sourceThreadId,
          targetThreadId,
          title: "Competing",
        })
        .pipe(Effect.exit, Effect.forkChild);
      yield* Effect.yieldNow;
      assert.equal(nativeFork.codex.forkSession.mock.calls.length, 1);

      yield* Deferred.succeed(releaseFirst, undefined);
      const first = yield* Fiber.join(firstFiber);
      const competingExit = yield* Fiber.join(competingFiber);
      assert.equal(Exit.isFailure(competingExit), true);
      assert.equal(nativeFork.codex.forkSession.mock.calls.length, 1);
      yield* provider.discardSessionFork({ fork: first });
    }),
  );

  it.effect("holds the target lifecycle fence through native fork persistence", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const directory = yield* ProviderSessionDirectory;
      const sourceThreadId = asThreadId("thread-fork-delete-race-source");
      const targetThreadId = asThreadId("thread-fork-delete-race-target");
      yield* provider.startSession(sourceThreadId, {
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        threadId: sourceThreadId,
        runtimeMode: "full-access",
      });

      const nativeForkStarted = yield* Deferred.make<void>();
      const releaseNativeFork = yield* Deferred.make<void>();
      nativeFork.codex.forkSession.mockImplementationOnce((input) =>
        Deferred.succeed(nativeForkStarted, undefined).pipe(
          Effect.andThen(Deferred.await(releaseNativeFork)),
          Effect.as({
            operationId: input.operationId,
            sourceThreadId: input.sourceThreadId,
            targetThreadId: input.targetThreadId,
            provider: CODEX_DRIVER,
            providerInstanceId: codexInstanceId,
            runtimeMode: "full-access",
            resumeCursor: { opaque: "fork-delete-race" },
          }),
        ),
      );

      const forkFiber = yield* provider
        .forkSession({
          operationId: "cmd-fork-delete-race",
          sourceThreadId,
          targetThreadId,
          title: "Fork racing hard delete",
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(nativeForkStarted);

      const quiesceFinished = yield* Deferred.make<void>();
      const quiesceFiber = yield* provider
        .quiesceThreadForHardDelete({ threadId: targetThreadId })
        .pipe(
          Effect.tap(() => Deferred.succeed(quiesceFinished, undefined)),
          Effect.forkChild,
        );
      yield* Effect.yieldNow;
      // The target fence cannot pass the in-flight native allocation; if it
      // did, the delayed target upsert below could resurrect a deleted row.
      assert.isTrue(Option.isNone(yield* Deferred.poll(quiesceFinished)));

      yield* Deferred.succeed(releaseNativeFork, undefined);
      yield* Fiber.join(forkFiber);
      yield* Fiber.join(quiesceFiber);
      yield* directory.remove(targetThreadId);
      assert.isTrue(Option.isNone(yield* directory.getBinding(targetThreadId)));
    }),
  );

  it.effect("deduplicates colliding lifecycle stripes for two-thread forks", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      // These ids collide under ProviderService's bounded FNV-1a stripe map.
      // A two-lock helper that acquired the same semaphore twice would hang.
      const sourceThreadId = asThreadId("thread-stripe-19");
      const targetThreadId = asThreadId("thread-stripe-82");
      yield* provider.startSession(sourceThreadId, {
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        threadId: sourceThreadId,
        runtimeMode: "full-access",
      });

      const fork = yield* provider.forkSession({
        operationId: "cmd-colliding-lifecycle-stripes",
        sourceThreadId,
        targetThreadId,
        title: "Colliding lifecycle stripes",
      });

      assert.equal(fork.targetThreadId, targetThreadId);
      assert.equal(nativeFork.codex.forkSession.mock.calls.length, 1);
    }),
  );
});

const restart = makeProviderServiceLayer();
restart.layer("ProviderServiceLive runtime restart", (it) => {
  beforeEach(restart.reset);

  it.effect("stops only the targeted provider instance", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const directory = yield* ProviderSessionDirectory;
      const codexThreadId = asThreadId("thread-codex-restart");
      const claudeThreadId = asThreadId("thread-claude-keep-running");

      yield* provider.startSession(codexThreadId, {
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        threadId: codexThreadId,
        runtimeMode: "full-access",
        cwd: "/repo/codex",
      });
      yield* provider.startSession(claudeThreadId, {
        provider: CLAUDE_AGENT_DRIVER,
        providerInstanceId: claudeAgentInstanceId,
        threadId: claudeThreadId,
        runtimeMode: "full-access",
        cwd: "/repo/claude",
      });

      const result = yield* provider.restartProviderRuntime({
        instanceId: codexInstanceId,
      });

      assert.equal(result.instanceId, codexInstanceId);
      assert.equal(result.provider, CODEX_DRIVER);
      assert.equal(result.stoppedSessionCount, 1);
      assert.equal(restart.codex.stopAll.mock.calls.length, 1);
      assert.equal(restart.claude.stopAll.mock.calls.length, 0);

      const remainingSessions = yield* provider.listSessions();
      assert.deepEqual(
        remainingSessions.map((session) => session.threadId),
        [claudeThreadId],
      );

      const codexBinding = Option.getOrThrow(yield* directory.getBinding(codexThreadId));
      assert.equal(codexBinding.status, "stopped");
      assert.equal(codexBinding.providerInstanceId, codexInstanceId);
      assert.deepEqual(codexBinding.resumeCursor, {
        opaque: `resume-${String(codexThreadId)}`,
      });
      assert.equal((codexBinding.runtimePayload as { activeTurnId?: unknown }).activeTurnId, null);
      assert.equal(
        (codexBinding.runtimePayload as { lastRuntimeEvent?: unknown }).lastRuntimeEvent,
        "provider.runtime.restart",
      );

      const claudeBinding = Option.getOrThrow(yield* directory.getBinding(claudeThreadId));
      assert.equal(claudeBinding.status, "running");
    }),
  );

  it.effect("does not recreate a retired binding from a stale restart snapshot", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const directory = yield* ProviderSessionDirectory;
      const threadId = asThreadId("thread-restart-hard-delete-race");
      yield* provider.startSession(threadId, {
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        threadId,
        runtimeMode: "full-access",
      });
      const staleSessions = yield* restart.codex.listSessions();
      const listStarted = yield* Deferred.make<void>();
      const releaseList = yield* Deferred.make<void>();
      restart.codex.listSessions.mockImplementationOnce(() =>
        Deferred.succeed(listStarted, undefined).pipe(
          Effect.andThen(Deferred.await(releaseList)),
          Effect.as(staleSessions),
        ),
      );

      const restartFiber = yield* provider
        .restartProviderRuntime({ instanceId: codexInstanceId })
        .pipe(Effect.forkChild);
      yield* Deferred.await(listStarted);
      yield* provider.quiesceThreadForHardDelete({ threadId });
      yield* directory.remove(threadId);

      // The restart observed the session before retirement, but every delayed
      // binding write must re-check the lifecycle fence under its permit.
      yield* Deferred.succeed(releaseList, undefined);
      yield* Fiber.join(restartFiber);
      assert.isTrue(Option.isNone(yield* directory.getBinding(threadId)));
    }),
  );
});

it.effect("ProviderServiceLive enforces enabled/disabled provider and custom instance policy", () =>
  Effect.gen(function* () {
    const customInstanceId = ProviderInstanceId.make("codex_personal");
    const codex = makeFakeCodexAdapter();
    const claude = makeFakeCodexAdapter(CLAUDE_AGENT_DRIVER);
    const unsupported = (driver: ProviderDriverKind) =>
      new ProviderUnsupportedError({ provider: driver });

    const runWith = (options: {
      readonly registry: ProviderAdapterRegistryShape;
      readonly settingsLayer: Layer.Layer<ServerSettingsService, ServerSettingsError>;
    }) =>
      makeProviderServiceLive().pipe(
        Layer.provide(Layer.succeed(ProviderAdapterRegistry, options.registry)),
        Layer.provide(
          ProviderSessionDirectoryLive.pipe(
            Layer.provide(
              ProviderSessionRuntimeRepositoryLive.pipe(Layer.provide(SqlitePersistenceTest)),
            ),
          ),
        ),
        Layer.provide(Layer.orDie(options.settingsLayer)),
        Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
      );

    // 1. Disabled built-in instance fails before touching adapter.
    const baseRegistry = makeAdapterRegistryMock({
      [CODEX_DRIVER]: codex.adapter,
      [CLAUDE_AGENT_DRIVER]: claude.adapter,
    });
    const disabledBuiltInFailure = yield* Effect.flip(
      Effect.gen(function* () {
        const provider = yield* ProviderService;
        return yield* provider.startSession(asThreadId("thread-disabled"), {
          provider: CLAUDE_AGENT_DRIVER,
          providerInstanceId: claudeAgentInstanceId,
          threadId: asThreadId("thread-disabled"),
          runtimeMode: "full-access",
        });
      }).pipe(
        Effect.provide(
          runWith({
            registry: {
              ...baseRegistry,
              getInstanceInfo: (id) =>
                id === claudeAgentInstanceId
                  ? Effect.succeed({
                      instanceId: id,
                      driverKind: CLAUDE_AGENT_DRIVER,
                      displayName: undefined,
                      enabled: false,
                      continuationIdentity: {
                        driverKind: CLAUDE_AGENT_DRIVER,
                        continuationKey: "claudeAgent:instance:claudeAgent",
                      },
                    })
                  : baseRegistry.getInstanceInfo(id),
            },
            settingsLayer: defaultServerSettingsLayer,
          }),
        ),
      ),
    );
    assert.instanceOf(disabledBuiltInFailure, ProviderValidationError);
    assert.include(disabledBuiltInFailure.issue, "Provider instance 'claudeAgent' is disabled");
    assert.equal(claude.startSession.mock.calls.length, 0);

    // 2. Enabled custom instance succeeds even when legacy driver is disabled.
    const customRegistry = (enabled: boolean): ProviderAdapterRegistryShape => ({
      getModels: () => Effect.succeed([]),
      getByInstance: (id) =>
        id === customInstanceId
          ? Effect.succeed(codex.adapter)
          : Effect.fail(unsupported(CODEX_DRIVER)),
      getInstanceInfo: (id) =>
        id === customInstanceId
          ? Effect.succeed({
              instanceId: id,
              driverKind: CODEX_DRIVER,
              displayName: "Codex Personal",
              enabled,
              continuationIdentity: {
                driverKind: CODEX_DRIVER,
                continuationKey: "codex:/Users/example/.codex",
              },
            })
          : Effect.fail(unsupported(CODEX_DRIVER)),
      listInstances: () => Effect.succeed([customInstanceId]),
      listProviders: () => Effect.succeed([CODEX_DRIVER] as const),
      streamChanges: Stream.empty,
      subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), (pubsub) =>
        PubSub.subscribe(pubsub),
      ),
    });

    const allowedSession = yield* Effect.gen(function* () {
      const provider = yield* ProviderService;
      return yield* provider.startSession(asThreadId("thread-enabled-custom"), {
        provider: CODEX_DRIVER,
        providerInstanceId: customInstanceId,
        threadId: asThreadId("thread-enabled-custom"),
        runtimeMode: "full-access",
      });
    }).pipe(
      Effect.provide(
        runWith({
          registry: customRegistry(true),
          settingsLayer: ServerSettingsService.layerTest({
            providers: { codex: { enabled: false } },
          }),
        }),
      ),
    );
    assert.equal(allowedSession.providerInstanceId, customInstanceId);
    assert.equal(codex.startSession.mock.calls.length, 1);

    // 3. Disabled custom instance fails before touching adapter.
    codex.startSession.mockClear();
    const disabledCustomFailure = yield* Effect.flip(
      Effect.gen(function* () {
        const provider = yield* ProviderService;
        return yield* provider.startSession(asThreadId("thread-disabled-instance"), {
          provider: CODEX_DRIVER,
          providerInstanceId: customInstanceId,
          threadId: asThreadId("thread-disabled-instance"),
          runtimeMode: "full-access",
        });
      }).pipe(
        Effect.provide(
          runWith({
            registry: customRegistry(false),
            settingsLayer: defaultServerSettingsLayer,
          }),
        ),
      ),
    );
    assert.instanceOf(disabledCustomFailure, ProviderValidationError);
    assert.include(disabledCustomFailure.issue, "Provider instance 'codex_personal' is disabled");
    assert.equal(codex.startSession.mock.calls.length, 0);
  }).pipe(Effect.provide(NodeServices.layer)),
);

const routing = makeProviderServiceLayer();

it.effect(
  "ProviderService recovery never borrows a former driver's or account's process limit",
  () =>
    Effect.gen(function* () {
      const first = makeFakeCodexAdapter();
      const second = makeFakeCodexAdapter();
      const grokDriver = ProviderDriverKind.make("grok");
      const grokInstanceId = ProviderInstanceId.make("grok");
      const grok = makeFakeCodexAdapter(grokDriver);
      const secondInstanceId = ProviderInstanceId.make("codex-second-policy-owner");
      const base = makeAdapterRegistryMock({
        [CODEX_DRIVER]: first.adapter,
        [grokDriver]: grok.adapter,
      });
      const registry: ProviderAdapterRegistryShape = {
        ...base,
        getByInstance: (instanceId) =>
          instanceId === secondInstanceId
            ? Effect.succeed(second.adapter)
            : base.getByInstance(instanceId),
        getInstanceInfo: (instanceId) =>
          instanceId === secondInstanceId
            ? base.getInstanceInfo(codexInstanceId).pipe(
                Effect.map((info) => ({
                  ...info,
                  instanceId,
                  continuationIdentity: {
                    driverKind: CODEX_DRIVER,
                    continuationKey: `synthetic-policy-owner:${instanceId}`,
                  },
                })),
              )
            : base.getInstanceInfo(instanceId),
        listInstances: () => Effect.succeed([codexInstanceId, secondInstanceId, grokInstanceId]),
      };
      const repositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
        Layer.provide(SqlitePersistenceTest),
      );
      const directoryLayer = ProviderSessionDirectoryLive.pipe(Layer.provide(repositoryLayer));
      const layer = Layer.mergeAll(
        directoryLayer,
        makeProviderServiceLive().pipe(
          Layer.provide(Layer.succeed(ProviderAdapterRegistry, registry)),
          Layer.provide(directoryLayer),
          Layer.provide(defaultServerSettingsLayer),
          Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
        ),
      );
      yield* Effect.gen(function* () {
        const provider = yield* ProviderService;
        const directory = yield* ProviderSessionDirectory;
        const threadId = asThreadId("exact-process-limit-owner-recovery");
        const start = (providerInstanceId: ProviderInstanceId, limit?: number) =>
          provider.startSession(threadId, {
            threadId,
            providerInstanceId,
            cwd: process.cwd(),
            additionalDirectories: [],
            runtimeMode: "approval-required",
            ...(limit !== undefined ? { maxConcurrentSubagents: limit } : {}),
          });
        const assertUnknown = () =>
          directory.getBinding(threadId).pipe(
            Effect.map((binding) => {
              assert.notProperty(
                Option.getOrThrow(binding).runtimePayload,
                "maxConcurrentSubagents",
              );
            }),
          );

        yield* start(codexInstanceId, 6);
        yield* start(secondInstanceId);
        assert.notProperty(second.startSession.mock.calls.at(-1)?.[0], "maxConcurrentSubagents");
        yield* assertUnknown();
        yield* second.stopAll();
        yield* provider.sendTurn({ threadId, input: "Synthetic recovery", attachments: [] });
        assert.notProperty(second.startSession.mock.calls.at(-1)?.[0], "maxConcurrentSubagents");
        yield* assertUnknown();

        // The second owner can report its own policy later. An unsupported new
        // driver still must not recover that value as its configured evidence.
        yield* start(secondInstanceId, 9);
        yield* start(grokInstanceId);
        yield* assertUnknown();
        yield* grok.stopAll();
        yield* provider.sendTurn({ threadId, input: "Synthetic Grok recovery", attachments: [] });
        assert.notProperty(grok.startSession.mock.calls.at(-1)?.[0], "maxConcurrentSubagents");
        yield* assertUnknown();
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ProviderServiceLive writes canonical events to the emitting thread segment", () =>
  Effect.gen(function* () {
    const codex = makeFakeCodexAdapter();
    const canonicalEvents: ProviderRuntimeEvent[] = [];
    const canonicalThreadIds: Array<string | null> = [];
    const registry = makeAdapterRegistryMock({
      [ProviderDriverKind.make("codex")]: codex.adapter,
    });
    const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
      Layer.provide(SqlitePersistenceTest),
    );
    const directoryLayer = ProviderSessionDirectoryLive.pipe(Layer.provide(runtimeRepositoryLayer));
    const providerLayer = makeProviderServiceLive({
      canonicalEventLogger: {
        filePath: "memory://provider-canonical-events",
        write: (event, threadId) => {
          canonicalEvents.push(event as ProviderRuntimeEvent);
          canonicalThreadIds.push(threadId ?? null);
          return Effect.void;
        },
        close: () => Effect.void,
      },
    }).pipe(
      Layer.provide(Layer.succeed(ProviderAdapterRegistry, registry)),
      Layer.provide(directoryLayer),
      Layer.provide(defaultServerSettingsLayer),
      Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
    );

    yield* Effect.gen(function* () {
      yield* ProviderService;
      yield* advanceTestClock(10);
      codex.emit({
        eventId: asEventId("evt-canonical-thread-segment"),
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-canonical-thread-segment"),
        createdAt: "2026-01-01T00:00:00.000Z",
        type: "turn.completed",
        payload: {
          state: "completed",
        },
        diagnostic: {
          summary: { version: 1, status: "error", subject: { kind: "root" } },
          snapshot: {
            version: 1,
            observedAt: "2026-01-01T00:00:00.000Z",
            source: "codex.app-server.notification",
            method: "turn/completed",
            native: {
              threadId: "private-native-diagnostic-thread",
              turnId: "private-native-diagnostic-turn",
            },
            message: "Private received error detail",
            json: '{"error":"private-diagnostic-sentinel"}',
            redacted: false,
            truncated: false,
            omittedFields: false,
          },
        },
      });
      yield* advanceTestClock(20);
    }).pipe(Effect.provide(providerLayer));

    assert.equal(canonicalEvents.length, 1);
    assert.equal(canonicalEvents[0]?.threadId, "thread-canonical-thread-segment");
    assert.deepEqual(canonicalThreadIds, ["thread-canonical-thread-segment"]);
    assert.equal(canonicalEvents[0]?.diagnostic, undefined);
    assert.notMatch(
      encodeProviderJsonString(canonicalEvents),
      /private-native-diagnostic|private-diagnostic-sentinel|Private received error detail/,
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ProviderServiceLive keeps question content on canonical/control paths and out of operational logs",
  () =>
    Effect.gen(function* () {
      const claude = makeFakeCodexAdapter(CLAUDE_AGENT_DRIVER);
      const nativeEvents = yield* PubSub.unbounded<ProviderRuntimeEvent>();
      // Admit this exact test-owned subscription before service acquisition. It
      // retains events even if the service's native reader has not run yet.
      const nativeSubscription = yield* PubSub.subscribe(nativeEvents);
      const adapter = {
        ...claude.adapter,
        streamEvents: Stream.fromSubscription(nativeSubscription),
      };
      const registry = makeAdapterRegistryMock({ [CLAUDE_AGENT_DRIVER]: adapter });
      const records: unknown[] = [];
      const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
        Layer.provide(SqlitePersistenceTest),
      );
      const directoryLayer = ProviderSessionDirectoryLive.pipe(
        Layer.provide(runtimeRepositoryLayer),
      );
      const layer = makeProviderServiceLive({
        canonicalEventLogger: {
          filePath: "memory://user-input-content-boundary",
          write: (record) =>
            Effect.sync(() => {
              records.push(record);
            }),
          close: () => Effect.void,
        },
      }).pipe(
        Layer.provide(Layer.succeed(ProviderAdapterRegistry, registry)),
        Layer.provide(directoryLayer),
        Layer.provide(defaultServerSettingsLayer),
        Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
      );
      yield* Effect.gen(function* () {
        const provider = yield* ProviderService;
        const threadId = asThreadId("input-content-boundary");
        yield* provider.startSession(threadId, {
          provider: CLAUDE_AGENT_DRIVER,
          providerInstanceId: claudeAgentInstanceId,
          threadId,
          runtimeMode: "approval-required",
        });
        const received = yield* provider.streamEvents.pipe(
          Stream.take(2),
          Stream.runCollect,
          Effect.forkChild({ startImmediately: true }),
        );
        const question = "private-question-content-sentinel";
        const answer = "private-answer-content-sentinel";
        const raw = {
          source: "claude.sdk.permission" as const,
          payload: { question, answer, private: "private-raw-sentinel" },
        };
        const requested: ProviderRuntimeEvent = {
          type: "user-input.requested",
          eventId: asEventId("privacy-requested"),
          provider: CLAUDE_AGENT_DRIVER,
          threadId,
          requestId: RuntimeRequestId.make("privacy-request"),
          createdAt: "2026-10-30T05:00:00.000Z",
          raw,
          payload: {
            questions: [
              { id: question, question, header: "Choice", options: [], multiSelect: false },
            ],
            isBlocking: true,
            supportsUnanswered: true,
          },
        };
        const resolved: ProviderRuntimeEvent = {
          type: "user-input.resolved",
          eventId: asEventId("privacy-resolved"),
          provider: CLAUDE_AGENT_DRIVER,
          threadId,
          requestId: RuntimeRequestId.make("privacy-request"),
          createdAt: "2026-10-30T05:00:01.000Z",
          raw,
          payload: { answers: { Answered: answer }, unanswered: { [question]: "skipped" } },
        };
        yield* PubSub.publish(nativeEvents, requested);
        yield* provider.respondToUserInput({
          threadId,
          requestId: asRequestId("privacy-request"),
          answers: { Answered: answer },
          unanswered: { [question]: "skipped" },
        });
        yield* PubSub.publish(nativeEvents, resolved);
        const events = yield* Fiber.join(received);
        assert.deepEqual(
          events.map((event) => event.payload),
          [requested.payload, resolved.payload],
        );
        assert.deepEqual(
          events.map((event) => event.raw),
          [raw, raw],
        );
        assert.deepEqual(claude.respondToUserInput.mock.calls, [
          [
            threadId,
            asRequestId("privacy-request"),
            { Answered: answer },
            { [question]: "skipped" },
          ],
        ]);
        assert.equal(records.length, 2);
        assert.notMatch(
          encodeProviderJsonString(records),
          /private-question|private-answer|private-raw/,
        );
        assert.deepEqual((records[0] as { payload: unknown }).payload, {
          contentOmitted: true,
          questionCount: 1,
          isBlocking: true,
          supportsUnanswered: true,
        });
        assert.deepEqual((records[1] as { payload: unknown }).payload, {
          contentOmitted: true,
          hasExplicitUnanswered: true,
        });
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ProviderServiceLive keeps persisted resumable sessions on startup", () =>
  Effect.gen(function* () {
    const codex = makeFakeCodexAdapter();
    const registry = makeAdapterRegistryMock({
      [ProviderDriverKind.make("codex")]: codex.adapter,
    });
    const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
      Layer.provide(SqlitePersistenceTest),
    );
    const directoryLayer = ProviderSessionDirectoryLive.pipe(
      Layer.provideMerge(runtimeRepositoryLayer),
    );
    const providerLayer = makeProviderServiceLive().pipe(
      Layer.provide(Layer.succeed(ProviderAdapterRegistry, registry)),
      Layer.provide(defaultServerSettingsLayer),
      Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
    );

    yield* Effect.gen(function* () {
      const directory = yield* ProviderSessionDirectory;
      yield* directory.upsert({
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: ThreadId.make("thread-stale"),
      });

      yield* Effect.gen(function* () {
        yield* ProviderService;
      }).pipe(Effect.provide(providerLayer));

      assert.equal(yield* directory.getProvider(asThreadId("thread-stale")), "codex");

      const repository = yield* ProviderSessionRuntimeRepository;
      assert.equal(
        Option.isSome(yield* repository.getByThreadId({ threadId: asThreadId("thread-stale") })),
        true,
      );

      const sql = yield* SqlClient.SqlClient;
      const legacyTableRows = yield* sql<{ readonly name: string }>`
        SELECT name
        FROM sqlite_master
        WHERE type = 'table' AND name = 'provider_sessions'
      `;
      assert.equal(legacyTableRows.length, 0);
    }).pipe(Effect.provide(directoryLayer.pipe(Layer.provideMerge(SqlitePersistenceTest))));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ProviderServiceLive restores rollback routing after restart using persisted thread mapping",
  () =>
    Effect.gen(function* () {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-provider-service-restart-"));
      const dbPath = path.join(tempDir, "orchestration.sqlite");
      const persistenceLayer = makeSqlitePersistenceLive(dbPath);
      const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
        Layer.provide(persistenceLayer),
      );

      const firstCodex = makeFakeCodexAdapter();
      const firstRegistry = makeAdapterRegistryMock({
        [ProviderDriverKind.make("codex")]: firstCodex.adapter,
      });

      const firstDirectoryLayer = ProviderSessionDirectoryLive.pipe(
        Layer.provide(runtimeRepositoryLayer),
      );
      const firstProviderLayer = makeProviderServiceLive().pipe(
        Layer.provide(Layer.succeed(ProviderAdapterRegistry, firstRegistry)),
        Layer.provide(firstDirectoryLayer),
        Layer.provide(defaultServerSettingsLayer),
        Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
      );
      const updatedResumeCursor = {
        threadId: asThreadId("thread-1"),
        resume: "resume-session-1",
        resumeSessionAt: "assistant-message-1",
        turnCount: 1,
      };

      const startedSession = yield* Effect.gen(function* () {
        const provider = yield* ProviderService;
        const threadId = asThreadId("thread-1");
        const session = yield* provider.startSession(threadId, {
          provider: ProviderDriverKind.make("codex"),
          providerInstanceId: codexInstanceId,
          cwd: "/tmp/project",
          runtimeMode: "full-access",
          threadId,
        });
        firstCodex.updateSession(threadId, (existing) => ({
          ...existing,
          status: "ready",
          resumeCursor: updatedResumeCursor,
          updatedAt: "2026-01-01T00:00:01.000Z",
        }));
        return session;
      }).pipe(Effect.provide(firstProviderLayer));

      const persistedAfterStopAll = yield* Effect.gen(function* () {
        const repository = yield* ProviderSessionRuntimeRepository;
        return yield* repository.getByThreadId({
          threadId: startedSession.threadId,
        });
      }).pipe(Effect.provide(runtimeRepositoryLayer));
      assert.equal(Option.isSome(persistedAfterStopAll), true);
      if (Option.isSome(persistedAfterStopAll)) {
        assert.equal(persistedAfterStopAll.value.status, "stopped");
        assert.deepEqual(persistedAfterStopAll.value.resumeCursor, updatedResumeCursor);
      }

      const secondCodex = makeFakeCodexAdapter();
      const secondRegistry = makeAdapterRegistryMock({
        [ProviderDriverKind.make("codex")]: secondCodex.adapter,
      });
      const secondDirectoryLayer = ProviderSessionDirectoryLive.pipe(
        Layer.provide(runtimeRepositoryLayer),
      );
      const secondProviderLayer = makeProviderServiceLive().pipe(
        Layer.provide(Layer.succeed(ProviderAdapterRegistry, secondRegistry)),
        Layer.provide(secondDirectoryLayer),
        Layer.provide(defaultServerSettingsLayer),
        Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
      );

      secondCodex.startSession.mockClear();
      secondCodex.rollbackThread.mockClear();

      yield* Effect.gen(function* () {
        const provider = yield* ProviderService;
        yield* provider.rollbackConversation({
          threadId: startedSession.threadId,
          numTurns: 1,
        });
      }).pipe(Effect.provide(secondProviderLayer));

      assert.equal(secondCodex.startSession.mock.calls.length, 1);
      const resumedStartInput = secondCodex.startSession.mock.calls[0]?.[0];
      assert.equal(typeof resumedStartInput === "object" && resumedStartInput !== null, true);
      if (resumedStartInput && typeof resumedStartInput === "object") {
        const startPayload = resumedStartInput as {
          provider?: string;
          cwd?: string;
          resumeCursor?: unknown;
          threadId?: string;
        };
        assert.equal(startPayload.provider, "codex");
        assert.equal(startPayload.cwd, "/tmp/project");
        assert.deepEqual(startPayload.resumeCursor, updatedResumeCursor);
        assert.equal(startPayload.threadId, startedSession.threadId);
      }
      assert.equal(secondCodex.rollbackThread.mock.calls.length, 1);
      const rollbackCall = secondCodex.rollbackThread.mock.calls[0];
      assert.equal(typeof rollbackCall?.[0], "string");
      assert.equal(rollbackCall?.[1], 1);

      fs.rmSync(tempDir, { recursive: true, force: true });
    }).pipe(Effect.provide(NodeServices.layer)),
);

routing.layer("ProviderServiceLive routing", (it) => {
  beforeEach(routing.reset);

  it.effect(
    "deduplicates concurrent private callback ACK retries and rejects altered responses",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService;
        const threadId = asThreadId("private-interaction-retry");
        yield* provider.startSession(threadId, {
          threadId,
          provider: CODEX_DRIVER,
          providerInstanceId: codexInstanceId,
          runtimeMode: "full-access",
        });
        const input = {
          threadId,
          requestId: asRequestId("private-request"),
          response: {
            action: "accept" as const,
            content: { credential: "private-answer", name: "test" },
          },
        };
        yield* Effect.all(
          [provider.respondToInteraction!(input), provider.respondToInteraction!(input)],
          { concurrency: 2 },
        );
        yield* provider.respondToInteraction!({
          ...input,
          response: { action: "accept", content: { name: "test", credential: "private-answer" } },
        });
        assert.equal(routing.codex.respondToUserInput.mock.calls.length, 1);
        const changed = yield* provider.respondToInteraction!({
          ...input,
          response: { action: "accept", content: { credential: "changed-private-secret" } },
        }).pipe(Effect.exit);
        assert.equal(changed._tag, "Failure");
        assert.equal(encodeProviderJsonString(changed).includes("changed-private-secret"), false);
        assert.equal(routing.codex.respondToUserInput.mock.calls.length, 1);
      }),
  );

  it.effect(
    "private callback failures are redacted and do not create successful receipts or resume sessions",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService;
        const threadId = asThreadId("private-interaction-failure");
        const absent = yield* provider.resolveInteractionUrl!({
          threadId,
          requestId: asRequestId("absent"),
        }).pipe(Effect.exit);
        assert.equal(absent._tag, "Failure");
        assert.equal(routing.codex.startSession.mock.calls.length, 0);
        yield* provider.startSession(threadId, {
          threadId,
          provider: CODEX_DRIVER,
          providerInstanceId: codexInstanceId,
          runtimeMode: "full-access",
        });
        routing.codex.respondToUserInput.mockImplementationOnce(() =>
          Effect.fail(
            new ProviderAdapterRequestError({
              provider: "codex",
              method: "interaction",
              detail: "private-upstream-secret",
            }),
          ),
        );
        const input = {
          threadId,
          requestId: asRequestId("retry-after-failure"),
          response: { action: "decline" as const },
        };
        const failed = yield* provider.respondToInteraction!(input).pipe(Effect.exit);
        assert.equal(failed._tag, "Failure");
        assert.equal(encodeProviderJsonString(failed).includes("private-upstream-secret"), false);
        yield* provider.respondToInteraction!(input);
        assert.equal(routing.codex.respondToUserInput.mock.calls.length, 2);
      }),
  );

  it.effect("routes explicit unanswered metadata only to an implementing adapter", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const claude = yield* provider.startSession(asThreadId("unanswered-claude"), {
        provider: CLAUDE_AGENT_DRIVER,
        providerInstanceId: claudeAgentInstanceId,
        threadId: asThreadId("unanswered-claude"),
        runtimeMode: "full-access",
      });
      const unanswered = { "Later?": "skipped" as const };
      yield* provider.respondToUserInput({
        threadId: claude.threadId,
        requestId: asRequestId("claude-pending"),
        answers: { "Now?": "Yes" },
        unanswered,
      });
      assert.deepEqual(routing.claude.respondToUserInput.mock.calls, [
        [claude.threadId, asRequestId("claude-pending"), { "Now?": "Yes" }, unanswered],
      ]);
      const codex = yield* provider.startSession(asThreadId("unanswered-codex"), {
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        threadId: asThreadId("unanswered-codex"),
        runtimeMode: "full-access",
      });
      const refused = yield* provider
        .respondToUserInput({
          threadId: codex.threadId,
          requestId: asRequestId("codex-pending"),
          answers: {},
          unanswered,
        })
        .pipe(Effect.exit);
      assert.equal(refused._tag, "Failure");
      assert.equal(routing.codex.respondToUserInput.mock.calls.length, 0);
      assert.equal(routing.claude.stopSession.mock.calls.length, 0);
      assert.equal(routing.codex.stopSession.mock.calls.length, 0);
    }),
  );

  it.effect("routes provider operations and rollback conversation", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;

      const session = yield* provider.startSession(asThreadId("thread-1"), {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: asThreadId("thread-1"),
        cwd: "/tmp/project",
        runtimeMode: "full-access",
      });
      assert.equal(session.provider, "codex");

      const sessions = yield* provider.listSessions();
      assert.equal(sessions.length, 1);

      const startedTurn = yield* provider.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });
      assert.equal(startedTurn.deliveryKind, "start");
      assert.equal(routing.codex.sendTurn.mock.calls.length, 1);

      yield* provider.interruptTurn({ threadId: session.threadId });
      assert.deepEqual(routing.codex.interruptTurn.mock.calls, [[session.threadId, undefined]]);

      yield* provider.respondToRequest({
        threadId: session.threadId,
        requestId: asRequestId("req-1"),
        decision: "accept",
      });
      assert.deepEqual(routing.codex.respondToRequest.mock.calls, [
        [session.threadId, asRequestId("req-1"), "accept"],
      ]);

      yield* provider.respondToUserInput({
        threadId: session.threadId,
        requestId: asRequestId("req-user-input-1"),
        answers: {
          sandbox_mode: "workspace-write",
        },
      });
      assert.deepEqual(routing.codex.respondToUserInput.mock.calls, [
        [
          session.threadId,
          asRequestId("req-user-input-1"),
          {
            sandbox_mode: "workspace-write",
          },
        ],
      ]);

      yield* provider.rollbackConversation({
        threadId: session.threadId,
        numTurns: 0,
      });

      yield* provider.stopSession({ threadId: session.threadId });
      routing.codex.startSession.mockClear();
      routing.codex.sendTurn.mockClear();

      yield* provider.sendTurn({
        threadId: session.threadId,
        input: "after-stop",
        attachments: [],
      });

      assert.equal(routing.codex.startSession.mock.calls.length, 1);
      const resumedStartInput = routing.codex.startSession.mock.calls[0]?.[0];
      assert.equal(typeof resumedStartInput === "object" && resumedStartInput !== null, true);
      if (resumedStartInput && typeof resumedStartInput === "object") {
        const startPayload = resumedStartInput as {
          provider?: string;
          cwd?: string;
          resumeCursor?: unknown;
          threadId?: string;
        };
        assert.equal(startPayload.provider, "codex");
        assert.equal(startPayload.cwd, "/tmp/project");
        assert.deepEqual(startPayload.resumeCursor, session.resumeCursor);
        assert.equal(startPayload.threadId, session.threadId);
      }
      assert.equal(routing.codex.sendTurn.mock.calls.length, 1);
    }),
  );

  it.effect(
    "routes direct Codex sendTurn through steer while the adapter owns an active turn",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService;
        const runtimeRepository = yield* ProviderSessionRuntimeRepository;

        const session = yield* provider.startSession(asThreadId("thread-active"), {
          provider: ProviderDriverKind.make("codex"),
          providerInstanceId: codexInstanceId,
          threadId: asThreadId("thread-active"),
          cwd: "/tmp/project",
          runtimeMode: "full-access",
        });
        routing.codex.updateSession(session.threadId, (current) => ({
          ...current,
          status: "running",
          activeTurnId: asTurnId("turn-active"),
        }));
        routing.codex.sendTurn.mockClear();
        routing.codex.steerTurn.mockClear();
        const messageId = MessageId.make("message-active-steer");
        const clientCorrelationId =
          "cafe-steer-v1:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        routing.codex.steerTurn.mockImplementationOnce((input) =>
          Effect.succeed({
            threadId: input.threadId,
            turnId: input.expectedTurnId,
            clientCorrelationId,
          }),
        );

        const turn = yield* provider.sendTurn({
          threadId: session.threadId,
          messageId,
          input: "this must be steered or queued",
          attachments: [],
        });

        assert.equal(turn.turnId, asTurnId("turn-active"));
        assert.equal(turn.clientCorrelationId, clientCorrelationId);
        assert.equal(turn.deliveryKind, "steer");
        assert.equal(routing.codex.sendTurn.mock.calls.length, 0);
        assert.equal(routing.codex.steerTurn.mock.calls.length, 1);
        assert.deepEqual(routing.codex.steerTurn.mock.calls[0]?.[0], {
          threadId: session.threadId,
          expectedTurnId: asTurnId("turn-active"),
          messageId,
          input: "this must be steered or queued",
        });

        const runningRuntime = yield* runtimeRepository.getByThreadId({
          threadId: session.threadId,
        });
        assert.equal(Option.isSome(runningRuntime), true);
        if (Option.isSome(runningRuntime)) {
          const payload = runningRuntime.value.runtimePayload;
          assert.equal(payload !== null && typeof payload === "object", true);
          if (payload !== null && typeof payload === "object" && !Array.isArray(payload)) {
            const runtimePayload = payload as {
              activeTurnId: string | null;
              lastRuntimeEvent: string | null;
            };
            assert.equal(runtimePayload.activeTurnId, "turn-active");
            assert.equal(runtimePayload.lastRuntimeEvent, "provider.steerTurn");
          }
        }
      }),
  );

  it.effect("does not retarget a terminal-recovery send through a concurrently active turn", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("thread-terminal-recovery-no-steer-fallback");
      const session = yield* provider.startSession(threadId, {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId,
        cwd: "/tmp/project",
        runtimeMode: "full-access",
      });
      routing.codex.updateSession(session.threadId, (current) => ({
        ...current,
        status: "running",
        activeTurnId: asTurnId("turn-newer"),
        resumeCursor: { threadId: "native-thread-newer" },
        codexRootTurnCompletion: {
          turnId: asTurnId("turn-newer"),
          providerThreadId: "native-thread-newer",
          observedAt: "2026-01-01T00:00:03.000Z",
        },
      }));
      routing.codex.sendTurn.mockClear();
      routing.codex.steerTurn.mockClear();
      const messageId = MessageId.make("message-terminal-recovery");

      const turn = yield* provider.sendTurn({
        threadId: session.threadId,
        messageId,
        allowActiveTurnSteerFallback: false,
        expectedCompletedRootTurnId: asTurnId("turn-original"),
        input: "deliver only as the next turn",
        attachments: [],
      });

      assert.equal(turn.turnId, asTurnId(`turn-${String(threadId)}`));
      assert.equal(routing.codex.steerTurn.mock.calls.length, 0);
      assert.equal(routing.codex.sendTurn.mock.calls.length, 1);
      // The fake adapter accepts so this boundary can inspect the request.
      // Production admission must reject this original pin atomically; the
      // service may never replace it with a later root's completion proof.
      assert.deepEqual(routing.codex.sendTurn.mock.calls[0]?.[0], {
        threadId,
        messageId,
        allowActiveTurnSteerFallback: false,
        expectedCompletedRootTurnId: asTurnId("turn-original"),
        input: "deliver only as the next turn",
        attachments: [],
      });
    }),
  );

  for (const scenario of [
    "valid",
    "missing-proof",
    "permanent",
    "wrong-turn",
    "wrong-runtime",
    "active",
    "missing-context",
    "conflicting-completion",
  ] as const) {
    it.effect(`failed-root continuation admission is exact: ${scenario}`, () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService;
        const threadId = asThreadId(`failed-root-service-${scenario}`);
        const turnId = asTurnId("original-failed-root");
        const subagentRuntimeId = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000041");
        const providerThreadId = "private-native-failed-conversation";
        yield* provider.startSession(threadId, {
          provider: CODEX_DRIVER,
          providerInstanceId: codexInstanceId,
          threadId,
          cwd: process.cwd(),
          runtimeMode: "approval-required",
        });
        routing.codex.updateSession(threadId, (current) => ({
          ...current,
          status: scenario === "active" ? "running" : "ready",
          subagentRuntimeId:
            scenario === "wrong-runtime"
              ? SubagentRuntimeId.make("00000000-0000-4000-8000-000000000042")
              : subagentRuntimeId,
          ...(scenario === "active" ? { activeTurnId: asTurnId("newer-root") } : {}),
          lastError: "Root failed",
          ...(scenario === "missing-proof"
            ? {}
            : {
                codexRootTurnFailure: {
                  turnId: scenario === "wrong-turn" ? asTurnId("different-failed-root") : turnId,
                  providerThreadId,
                  observedAt: "2026-01-01T00:00:02.000Z",
                  ...(scenario === "permanent" ? {} : { category: "transport" as const }),
                },
              }),
        }));
        if (scenario === "missing-context") yield* routing.codex.adapter.stopSession(threadId);
        routing.codex.startSession.mockClear();
        routing.codex.sendTurn.mockClear();
        routing.codex.steerTurn.mockClear();
        const input = {
          threadId,
          input: "Continue from the current conversation state.",
          attachments: [],
          expectedFailedRoot: { turnId, providerThreadId, subagentRuntimeId },
          ...(scenario === "conflicting-completion" ? { expectedCompletedRootTurnId: turnId } : {}),
        };
        const exit = yield* provider.sendTurn(input).pipe(Effect.exit);
        assert.equal(Exit.isSuccess(exit), scenario === "valid");
        assert.equal(routing.codex.startSession.mock.calls.length, 0);
        assert.equal(routing.codex.steerTurn.mock.calls.length, 0);
        assert.equal(routing.codex.sendTurn.mock.calls.length, scenario === "valid" ? 1 : 0);
        if (scenario === "valid")
          assert.deepEqual(routing.codex.sendTurn.mock.calls[0]?.[0], {
            ...input,
            allowActiveTurnSteerFallback: false,
          });
      }),
    );
  }

  for (const scenario of [
    "running",
    "terminal-before-ack",
    "stopped",
    "replacement-runtime",
    "replacement-account",
    "replacement-owner",
    "newer-root",
    "unknown-inventory",
    "foreign-ack-thread",
  ] as const) {
    it.effect(`failed-root ACK persistence retains only fresh owning context: ${scenario}`, () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService;
        const directory = yield* ProviderSessionDirectory;
        const threadId = asThreadId(`failed-root-ack-${scenario}`);
        const failedTurnId = asTurnId("failed-before-continuation");
        const acceptedTurnId = asTurnId("accepted-continuation");
        const runtimeId = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000043");
        const replacementRuntimeId = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000044");
        const providerThreadId = "private-ack-context";
        const terminalAt = "2026-01-01T00:00:03.000Z";
        yield* provider.startSession(threadId, {
          provider: CODEX_DRIVER,
          providerInstanceId: codexInstanceId,
          threadId,
          runtimeMode: "approval-required",
          cwd: process.cwd(),
        });
        routing.codex.updateSession(threadId, (session) => ({
          ...session,
          status: "ready",
          subagentRuntimeId: runtimeId,
          lastError: "Original root failed",
          codexRootTurnFailure: {
            turnId: failedTurnId,
            providerThreadId,
            observedAt: "2026-01-01T00:00:02.000Z",
            category: "transport",
          },
        }));
        yield* directory.upsert({
          threadId,
          provider: CODEX_DRIVER,
          providerInstanceId: codexInstanceId,
          status: "error",
          runtimePayload: {
            subagentRuntimeId: runtimeId,
            activeTurnId: null,
            lastError: "Original root failed",
          },
        });
        const listImplementation = routing.codex.listSessions.getMockImplementation()!;
        let beforeAckBinding: unknown;
        routing.codex.sendTurn.mockImplementationOnce(() =>
          Effect.gen(function* () {
            routing.codex.updateSession(threadId, (session) => {
              const { codexRootTurnFailure: _failure, ...ordinary } = session;
              if (scenario === "terminal-before-ack")
                return {
                  ...ordinary,
                  status: "ready",
                  updatedAt: terminalAt,
                  lastError: "Continuation root failed",
                  codexRootTurnFailure: {
                    turnId: acceptedTurnId,
                    providerThreadId,
                    observedAt: terminalAt,
                  },
                };
              return {
                ...ordinary,
                status: "running",
                activeTurnId: acceptedTurnId,
                ...(scenario === "replacement-runtime"
                  ? { subagentRuntimeId: replacementRuntimeId }
                  : {}),
              };
            });
            if (scenario === "terminal-before-ack")
              yield* directory.upsert({
                threadId,
                provider: CODEX_DRIVER,
                providerInstanceId: codexInstanceId,
                status: "error",
                runtimePayload: {
                  activeTurnId: null,
                  lastError: "Continuation root failed",
                  lastRuntimeEvent: "turn.completed",
                  lastRuntimeEventAt: terminalAt,
                },
              });
            if (scenario === "stopped") {
              yield* routing.codex.stopSession(threadId);
              yield* directory.upsert({
                threadId,
                provider: CODEX_DRIVER,
                providerInstanceId: codexInstanceId,
                status: "stopped",
                runtimePayload: { activeTurnId: null },
              });
            }
            if (scenario === "replacement-account")
              yield* directory.upsert({
                threadId,
                provider: CLAUDE_AGENT_DRIVER,
                providerInstanceId: claudeAgentInstanceId,
                status: "running",
                runtimePayload: { activeTurnId: "replacement-root" },
              });
            if (scenario === "replacement-runtime")
              yield* directory.upsert({
                threadId,
                provider: CODEX_DRIVER,
                providerInstanceId: codexInstanceId,
                status: "running",
                runtimePayload: {
                  subagentRuntimeId: replacementRuntimeId,
                  activeTurnId: "replacement-root",
                },
              });
            if (scenario === "replacement-owner")
              yield* directory.upsert({
                threadId,
                provider: CODEX_DRIVER,
                providerInstanceId: codexInstanceId,
                status: "running",
                runtimePayload: { runtimeOwnerId: "different-owner", activeTurnId: acceptedTurnId },
              });
            if (scenario === "newer-root")
              yield* directory.upsert({
                threadId,
                provider: CODEX_DRIVER,
                providerInstanceId: codexInstanceId,
                status: "running",
                runtimePayload: { activeTurnId: "newer-root" },
              });
            if (scenario === "unknown-inventory")
              routing.codex.listSessions.mockImplementation(() =>
                Effect.die(new Error("private-inventory-diagnostic")),
              );
            beforeAckBinding = Option.getOrThrow(yield* directory.getBinding(threadId));
            return {
              threadId:
                scenario === "foreign-ack-thread" ? asThreadId("foreign-ack-thread") : threadId,
              turnId: acceptedTurnId,
            };
          }).pipe(Effect.orDie),
        );
        const accepted = yield* provider
          .sendTurn({
            threadId,
            input: "Continue in the current native context.",
            expectedFailedRoot: {
              turnId: failedTurnId,
              providerThreadId,
              subagentRuntimeId: runtimeId,
            },
          })
          .pipe(
            Effect.ensuring(
              Effect.sync(() => routing.codex.listSessions.mockImplementation(listImplementation)),
            ),
          );
        assert.equal(accepted.turnId, acceptedTurnId);
        const binding = Option.getOrThrow(yield* directory.getBinding(threadId));
        if (scenario === "running") {
          assert.equal(binding.status, "running");
          assert.equal(
            (binding.runtimePayload as { activeTurnId?: unknown }).activeTurnId,
            acceptedTurnId,
          );
        } else if (scenario === "terminal-before-ack") {
          assert.equal((binding.runtimePayload as { activeTurnId?: unknown }).activeTurnId, null);
          assert.equal(
            (binding.runtimePayload as { lastError?: unknown }).lastError,
            "Continuation root failed",
          );
          assert.equal(
            (binding.runtimePayload as { lastRuntimeEventAt?: unknown }).lastRuntimeEventAt,
            terminalAt,
          );
        } else assert.deepEqual(binding, beforeAckBinding);
        assert.equal(routing.codex.sendTurn.mock.calls.length, 1);
      }),
    );
  }

  it.effect("refuses a retired native review before reaching the live adapter", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("native-review-no-steer");
      yield* provider.startSession(threadId, {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId,
        cwd: "/tmp/project",
        runtimeMode: "approval-required",
      });
      routing.codex.updateSession(threadId, (current) => ({
        ...current,
        status: "running",
        activeTurnId: asTurnId("existing"),
      }));
      routing.codex.sendTurn.mockClear();
      routing.codex.steerTurn.mockClear();
      const legacyRequest: unknown = {
        threadId,
        input: "Native review",
        codexReview: { type: "baseBranch", branch: "main" },
      };
      const error = yield* provider
        .sendTurn(legacyRequest as Parameters<typeof provider.sendTurn>[0])
        .pipe(Effect.flip);
      assert.equal(error._tag, "ProviderValidationError");
      assert.equal(routing.codex.sendTurn.mock.calls.length, 0);
      assert.equal(routing.codex.steerTurn.mock.calls.length, 0);
    }),
  );

  it.effect("starts a new root turn while completed-root subagents remain running", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("thread-completed-root-subagents-running");
      const rootTurnId = asTurnId("turn-completed-root");
      const providerThreadId = "native-thread-completed-root";
      const session = yield* provider.startSession(threadId, {
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        threadId,
        cwd: "/tmp/project",
        runtimeMode: "full-access",
      });
      routing.codex.updateSession(session.threadId, (current) => ({
        ...current,
        status: "running",
        activeTurnId: rootTurnId,
        resumeCursor: { threadId: providerThreadId },
        codexRootTurnCompletion: {
          turnId: rootTurnId,
          providerThreadId,
          observedAt: "2026-01-01T00:00:02.000Z",
        },
      }));
      routing.codex.sendTurn.mockClear();
      routing.codex.steerTurn.mockClear();
      const messageId = MessageId.make("message-after-completed-root");

      const turn = yield* provider.sendTurn({
        threadId,
        messageId,
        input: "continue with the next root turn",
        attachments: [],
      });

      // Aggregate running state is still needed to show subagent progress.
      // The native root-completion proof changes only submission admission.
      assert.equal(turn.turnId, asTurnId(`turn-${String(threadId)}`));
      assert.equal(routing.codex.steerTurn.mock.calls.length, 0);
      assert.equal(routing.codex.sendTurn.mock.calls.length, 1);
      assert.deepEqual(routing.codex.sendTurn.mock.calls[0]?.[0], {
        threadId,
        messageId,
        expectedCompletedRootTurnId: rootTurnId,
        input: "continue with the next root turn",
        attachments: [],
      });
    }),
  );

  it.effect("does not use completion evidence from another root turn or native thread", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      for (const mismatch of ["turn", "thread"] as const) {
        const threadId = asThreadId(`thread-mismatched-root-completion-${mismatch}`);
        const rootTurnId = asTurnId(`turn-active-root-${mismatch}`);
        const providerThreadId = `native-thread-active-root-${mismatch}`;
        const session = yield* provider.startSession(threadId, {
          provider: CODEX_DRIVER,
          providerInstanceId: codexInstanceId,
          threadId,
          cwd: "/tmp/project",
          runtimeMode: "full-access",
        });
        routing.codex.updateSession(session.threadId, (current) => ({
          ...current,
          status: "running",
          activeTurnId: rootTurnId,
          resumeCursor: { threadId: providerThreadId },
          codexRootTurnCompletion: {
            turnId: mismatch === "turn" ? asTurnId("turn-older-root") : rootTurnId,
            providerThreadId: mismatch === "thread" ? "native-thread-older" : providerThreadId,
            observedAt: "2026-01-01T00:00:02.000Z",
          },
        }));
        routing.codex.sendTurn.mockClear();
        routing.codex.steerTurn.mockClear();

        const turn = yield* provider.sendTurn({
          threadId,
          input: "follow the currently active root",
          attachments: [],
        });

        assert.equal(turn.turnId, rootTurnId);
        assert.equal(routing.codex.sendTurn.mock.calls.length, 0);
        assert.equal(routing.codex.steerTurn.mock.calls.length, 1);
        assert.equal(routing.codex.steerTurn.mock.calls[0]?.[0].expectedTurnId, rootTurnId);
      }
    }),
  );

  it.effect(
    "routes direct Claude sendTurn into its queued follow-up path while a turn is active",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService;

        const session = yield* provider.startSession(asThreadId("thread-claude-active"), {
          provider: CLAUDE_AGENT_DRIVER,
          providerInstanceId: claudeAgentInstanceId,
          threadId: asThreadId("thread-claude-active"),
          cwd: "/tmp/project",
          runtimeMode: "full-access",
        });
        routing.claude.updateSession(session.threadId, (current) => ({
          ...current,
          status: "running",
          activeTurnId: asTurnId("turn-claude-active"),
        }));
        routing.claude.sendTurn.mockClear();
        routing.claude.steerTurn.mockClear();

        const turn = yield* provider.sendTurn({
          threadId: session.threadId,
          messageId: MessageId.make("claude-send-reconciled-to-steer"),
          intentSequence: 37,
          input: "queue this without interrupting Claude",
          attachments: [],
        });

        assert.equal(turn.turnId, asTurnId("turn-claude-active"));
        // Unlike Codex, Claude does not return a steer correlation token. The
        // service result must still identify this as existing-turn delivery.
        assert.equal(turn.clientCorrelationId, undefined);
        assert.equal(turn.deliveryKind, "steer");
        assert.equal(routing.claude.sendTurn.mock.calls.length, 0);
        assert.equal(routing.claude.steerTurn.mock.calls.length, 1);
        assert.deepEqual(routing.claude.steerTurn.mock.calls[0]?.[0], {
          threadId: session.threadId,
          expectedTurnId: asTurnId("turn-claude-active"),
          messageId: MessageId.make("claude-send-reconciled-to-steer"),
          intentSequence: 37,
          input: "queue this without interrupting Claude",
        });
      }),
  );

  it.effect("reports Claude input queued during a start only for the observed runtime", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("thread-claude-waking");
      yield* provider.startSession(threadId, {
        provider: CLAUDE_AGENT_DRIVER,
        providerInstanceId: claudeAgentInstanceId,
        threadId,
        cwd: "/tmp/project",
        runtimeMode: "full-access",
      });
      const turnId = asTurnId("claude-background");
      for (const runtime of [
        SubagentRuntimeId.make("00000000-0000-4000-8000-000000000953"),
        CLAUDE_HISTORY_RUNTIME,
      ]) {
        routing.claude.sendTurn.mockImplementationOnce(() =>
          Effect.succeed({ threadId, turnId, claudeBackgroundSteerRuntimeId: runtime }),
        );
        const accepted = yield* provider.sendTurn({ threadId, input: "Continue" });
        assert.deepEqual(accepted, {
          threadId,
          turnId,
          deliveryKind: runtime === CLAUDE_HISTORY_RUNTIME ? "steer" : "start",
        });
      }
    }),
  );

  it.effect("recovers stale persisted sessions for rollback by resuming thread identity", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;

      const initial = yield* provider.startSession(asThreadId("thread-1"), {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: asThreadId("thread-1"),
        cwd: "/tmp/project",
        runtimeMode: "full-access",
      });
      yield* routing.codex.stopSession(initial.threadId);
      routing.codex.startSession.mockClear();
      routing.codex.rollbackThread.mockClear();

      yield* provider.rollbackConversation({
        threadId: initial.threadId,
        numTurns: 1,
      });

      assert.equal(routing.codex.startSession.mock.calls.length, 1);
      const resumedStartInput = routing.codex.startSession.mock.calls[0]?.[0];
      assert.equal(typeof resumedStartInput === "object" && resumedStartInput !== null, true);
      if (resumedStartInput && typeof resumedStartInput === "object") {
        const startPayload = resumedStartInput as {
          provider?: string;
          cwd?: string;
          resumeCursor?: unknown;
          threadId?: string;
        };
        assert.equal(startPayload.provider, "codex");
        assert.equal(startPayload.cwd, "/tmp/project");
        assert.deepEqual(startPayload.resumeCursor, initial.resumeCursor);
        assert.equal(startPayload.threadId, initial.threadId);
      }
      assert.equal(routing.codex.rollbackThread.mock.calls.length, 1);
      const rollbackCall = routing.codex.rollbackThread.mock.calls[0];
      assert.equal(rollbackCall?.[1], 1);
    }),
  );

  it.effect("reads ended Codex detail through immutable provenance after a Claude switch", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const runtimeRepository = yield* ProviderSessionRuntimeRepository;
      const sql = yield* SqlClient.SqlClient;
      const threadId = asThreadId("thread-subagent-detail-recovery");
      yield* sql`
        INSERT INTO projection_threads (
          thread_id, project_id, title, branch, worktree_path,
          latest_turn_id, created_at, updated_at
        ) VALUES (
          ${threadId}, 'project-subagent-detail-recovery', 'Subagent detail recovery',
          NULL, NULL, NULL,
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
        )
      `;
      const codexSession = yield* provider.startSession(threadId, {
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        threadId,
        cwd: "/tmp/project-subagent-detail",
        runtimeMode: "full-access",
      });
      const { turnId } = yield* provider.sendTurn({
        threadId,
        input: "Run completed child",
        attachments: [],
      });
      routing.codex.emit({
        type: "task.started",
        eventId: asEventId("event-subagent-detail-recovery"),
        provider: CODEX_DRIVER,
        createdAt: "2026-01-01T00:00:01.000Z",
        threadId,
        turnId,
        payload: {
          taskId: "provider-child-completed",
          taskType: "subagent",
          description: "Read completed child history",
          subagent: { threadId: "provider-child-completed", status: "completed" },
        },
      });
      yield* advanceTestClock(50);
      yield* provider.stopSession({ threadId });
      // Replace the mutable root binding before reading the ended child. The
      // detail call must still route through the immutable Codex provenance
      // captured with the lifecycle event, never through current Claude state.
      yield* provider.startSession(threadId, {
        provider: CLAUDE_AGENT_DRIVER,
        providerInstanceId: claudeAgentInstanceId,
        threadId,
        cwd: "/tmp/project-after-provider-switch",
        runtimeMode: "full-access",
      });
      const persistedBeforeRead = yield* runtimeRepository.getByThreadId({ threadId });
      routing.codex.startSession.mockClear();
      routing.codex.readSubagentDetail.mockClear();
      routing.claude.readSubagentDetail.mockClear();
      const rootToJsonSentinel = "provider-service-root-to-json-must-not-cross";
      const nestedToJsonSentinel = "provider-service-message-to-json-must-not-cross";
      const privateFieldSentinel = "provider-service-private-field-must-not-cross";
      const providerOwnedDetail = {
        activities: [
          {
            key: "a0",
            kind: "file_read" as const,
            detail: "src/provider.ts",
            rawInput: privateFieldSentinel,
            toJSON: () => ({ leaked: nestedToJsonSentinel }),
          },
        ],
        messages: [
          {
            key: "m0",
            role: "user" as const,
            text: "Assignment for provider-child-completed",
            privateProviderField: privateFieldSentinel,
            toJSON: () => ({ leaked: nestedToJsonSentinel }),
          },
          {
            key: "m1",
            role: "assistant" as const,
            text: "Completed safely.",
            phase: "final_answer" as const,
            timestamp: "2026-01-01T00:00:12.000Z",
          },
        ],
        gaps: [],
        truncated: true,
        historyIncomplete: true,
        privateProviderField: privateFieldSentinel,
        toJSON: () => ({ leaked: rootToJsonSentinel }),
      };
      routing.codex.readSubagentDetail.mockImplementationOnce(() =>
        Effect.succeed(providerOwnedDetail),
      );

      const detail = yield* provider.readSubagentDetail({
        threadId,
        turnId,
        subagentId: "provider-child-completed",
      });

      assert.equal(detail.provider, CODEX_DRIVER);
      assert.equal(detail.providerInstanceId, codexInstanceId);
      assert.deepEqual(detail.activities, [
        { key: "a0", kind: "file_read", detail: "src/provider.ts" },
      ]);
      assert.deepEqual(detail.messages, [
        { key: "m0", role: "user", text: "Assignment for provider-child-completed" },
        {
          key: "m1",
          role: "assistant",
          text: "Completed safely.",
          phase: "final_answer",
          timestamp: "2026-01-01T00:00:12.000Z",
        },
      ]);
      assert.deepEqual(detail.gaps, []);
      assert.equal(detail.truncated, true);
      assert.equal(detail.historyIncomplete, true);
      const serializedDetail = encodeProviderJsonString(detail);
      assert.notInclude(serializedDetail, rootToJsonSentinel);
      assert.notInclude(serializedDetail, nestedToJsonSentinel);
      assert.notInclude(serializedDetail, privateFieldSentinel);
      assert.equal("toJSON" in detail, false);
      assert.equal(detail.messages[0] === undefined || "toJSON" in detail.messages[0], false);
      assert.equal(routing.codex.startSession.mock.calls.length, 0);
      assert.deepEqual(routing.codex.readSubagentDetail.mock.calls[0], [
        threadId,
        "provider-child-completed",
        {
          resumeCursor: codexSession.resumeCursor,
          cwd: "/tmp/project-subagent-detail",
        },
      ]);
      assert.equal(routing.claude.readSubagentDetail.mock.calls.length, 0);

      const invalidDetailSentinel = "invalid-provider-detail-must-not-cross-service";
      routing.codex.readSubagentDetail.mockImplementationOnce(() =>
        Effect.succeed({
          messages: [
            { key: "duplicate", role: "user", text: invalidDetailSentinel },
            { key: "duplicate", role: "assistant", text: "duplicate key" },
          ],
          gaps: [],
          truncated: false,
        }),
      );
      const invalidDetailError = yield* provider
        .readSubagentDetail({
          threadId,
          turnId,
          subagentId: "provider-child-completed",
        })
        .pipe(Effect.flip);
      assert.equal(invalidDetailError._tag, "ProviderSubagentDetailReadError");
      if (invalidDetailError._tag === "ProviderSubagentDetailReadError") {
        assert.equal(invalidDetailError.reason, "provider-response-invalid");
      }
      assert.notInclude(encodeProviderJsonString(invalidDetailError), invalidDetailSentinel);
      assert.deepEqual(yield* runtimeRepository.getByThreadId({ threadId }), persistedBeforeRead);
    }),
  );

  it.effect("never starts a root session or overwrites its binding when history read fails", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const runtimeRepository = yield* ProviderSessionRuntimeRepository;
      const sql = yield* SqlClient.SqlClient;
      const threadId = asThreadId("thread-subagent-detail-rejected-resume");
      yield* sql`
        INSERT INTO projection_threads (
          thread_id, project_id, title, branch, worktree_path,
          latest_turn_id, created_at, updated_at
        ) VALUES (
          ${threadId}, 'project-subagent-detail-rejected-resume', 'Rejected subagent detail',
          NULL, NULL, NULL,
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
        )
      `;
      yield* provider.startSession(threadId, {
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        threadId,
        cwd: "/tmp/project-subagent-detail-rejected-resume",
        runtimeMode: "full-access",
      });
      const { turnId } = yield* provider.sendTurn({
        threadId,
        input: "Run child with rejected history",
        attachments: [],
      });
      routing.codex.emit({
        type: "task.started",
        eventId: asEventId("event-subagent-detail-rejected-resume"),
        provider: CODEX_DRIVER,
        createdAt: "2026-01-01T00:00:02.000Z",
        threadId,
        turnId,
        payload: {
          taskId: "provider-child-ended",
          taskType: "subagent",
          description: "Read rejected child history",
          subagent: { threadId: "provider-child-ended", status: "completed" },
        },
      });
      yield* advanceTestClock(50);
      yield* provider.stopSession({ threadId });
      const persistedBeforeRead = yield* runtimeRepository.getByThreadId({ threadId });
      routing.codex.startSession.mockClear();
      routing.codex.readSubagentDetail.mockClear();
      routing.codex.readSubagentDetail.mockImplementationOnce(() =>
        Effect.fail(makeProviderSubagentDetailReadError("root-thread-unavailable")),
      );

      const exit = yield* provider
        .readSubagentDetail({
          threadId,
          turnId,
          subagentId: "provider-child-ended",
        })
        .pipe(Effect.exit);

      assert.equal(Exit.isFailure(exit), true);
      assert.equal(routing.codex.startSession.mock.calls.length, 0);
      assert.equal(routing.codex.readSubagentDetail.mock.calls.length, 1);
      assert.deepEqual(yield* runtimeRepository.getByThreadId({ threadId }), persistedBeforeRead);
    }),
  );

  it.effect("fails closed when one turn reports conflicting immutable history roots", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const directory = yield* ProviderSessionDirectory;
      const runtimeRepository = yield* ProviderSessionRuntimeRepository;
      const sql = yield* SqlClient.SqlClient;
      const threadId = asThreadId("thread-conflicting-subagent-history-root");
      yield* sql`
        INSERT INTO projection_threads (
          thread_id, project_id, title, branch, worktree_path,
          latest_turn_id, created_at, updated_at
        ) VALUES (
          ${threadId}, 'project-conflicting-subagent-history-root',
          'Conflicting subagent history root', NULL, NULL, NULL,
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
        )
      `;
      const session = yield* provider.startSession(threadId, {
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        threadId,
        cwd: "/tmp/original-history-root",
        runtimeMode: "full-access",
      });
      const { turnId } = yield* provider.sendTurn({
        threadId,
        input: "run children from one immutable root",
        attachments: [],
      });
      routing.codex.emit({
        type: "task.started",
        eventId: asEventId("event-original-subagent-history-root"),
        provider: CODEX_DRIVER,
        createdAt: "2026-01-01T00:00:01.000Z",
        threadId,
        turnId,
        payload: {
          taskId: "child-original-root",
          taskType: "subagent",
          description: "Original rooted child",
          subagent: { threadId: "child-original-root", status: "active" },
        },
      });
      yield* advanceTestClock(50);

      assert.equal(
        Option.isSome(
          yield* runtimeRepository.getSubagentHistoryBinding({
            threadId,
            turnId,
            subagentId: "child-original-root",
            historyId: null,
          }),
        ),
        true,
      );

      // Simulate a corrupted/replaced live binding without changing the Cafe
      // turn. The lifecycle event remains observable, but its child must not
      // inherit or replace the first root's private routing provenance.
      yield* directory.upsert({
        threadId,
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        resumeCursor: { threadId: "provider-root-conflict" },
        runtimePayload: { cwd: "/tmp/conflicting-history-root" },
      });
      routing.codex.emit({
        type: "task.started",
        eventId: asEventId("event-conflicting-subagent-history-root"),
        provider: CODEX_DRIVER,
        createdAt: "2026-01-01T00:00:02.000Z",
        threadId,
        turnId,
        payload: {
          taskId: "child-conflicting-root",
          taskType: "subagent",
          description: "Conflicting rooted child",
          subagent: { threadId: "child-conflicting-root", status: "active" },
        },
      });
      yield* advanceTestClock(50);

      assert.equal(
        Option.isNone(
          yield* runtimeRepository.getSubagentHistoryBinding({
            threadId,
            turnId,
            subagentId: "child-conflicting-root",
            historyId: null,
          }),
        ),
        true,
      );
      const original = yield* runtimeRepository.getSubagentHistoryBinding({
        threadId,
        turnId,
        subagentId: "child-original-root",
        historyId: null,
      });
      assert.equal(Option.isSome(original), true);
      if (Option.isSome(original)) {
        assert.deepEqual(original.value.resumeCursor, session.resumeCursor);
        assert.equal(original.value.cwd, "/tmp/original-history-root");
      }
    }),
  );

  it.effect("routes provider-neutral Claude detail with exact history identity and cwd", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const sql = yield* SqlClient.SqlClient;
      const threadId = asThreadId("thread-claude-subagent-detail");
      yield* sql`
        INSERT INTO projection_threads (
          thread_id, project_id, title, branch, worktree_path,
          latest_turn_id, created_at, updated_at
        ) VALUES (
          ${threadId}, 'project-claude-subagent-detail', 'Claude subagent detail',
          NULL, NULL, NULL,
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
        )
      `;
      const session = yield* provider.startSession(threadId, {
        provider: CLAUDE_AGENT_DRIVER,
        providerInstanceId: claudeAgentInstanceId,
        threadId,
        cwd: "/tmp/project-claude-detail",
        runtimeMode: "full-access",
      });
      const { turnId } = yield* provider.sendTurn({
        threadId,
        input: "Run Claude child",
        attachments: [],
      });
      routing.claude.emit({
        type: "task.progress",
        eventId: asEventId("event-claude-subagent-detail"),
        provider: CLAUDE_AGENT_DRIVER,
        subagentRuntimeId: session.subagentRuntimeId,
        claudeSubagentHistorySessionId: CLAUDE_HISTORY_ROOT,
        createdAt: "2026-01-01T00:00:03.000Z",
        threadId,
        turnId,
        payload: {
          taskId: "claude-task-1",
          description: "Reading Claude child history",
          subagent: {
            threadId: "claude-task-1",
            historyId: "claude-agent-1",
            status: "active",
          },
        },
      });
      yield* advanceTestClock(50);
      routing.claude.readSubagentDetail.mockClear();

      const detail = yield* provider.readSubagentDetail({
        threadId,
        turnId,
        subagentId: "claude-task-1",
        historyId: "claude-agent-1",
      });
      assert.equal(detail.provider, CLAUDE_AGENT_DRIVER);
      assert.equal(detail.providerInstanceId, claudeAgentInstanceId);
      assert.deepEqual(detail.messages, [
        { key: "m0", role: "user", text: "Assignment for claude-task-1" },
        { key: "m1", role: "assistant", text: "Completed safely." },
      ]);
      assert.deepEqual(detail.gaps, []);
      assert.deepEqual(routing.claude.readSubagentDetail.mock.calls[0], [
        threadId,
        "claude-task-1",
        {
          resumeCursor: session.resumeCursor,
          cwd: "/tmp/project-claude-detail",
          historyId: "claude-agent-1",
        },
      ]);
    }),
  );

  it.effect(
    "captures a fresh active Claude native history root without a resumable checkpoint",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService;
        const directory = yield* ProviderSessionDirectory;
        const repository = yield* ProviderSessionRuntimeRepository;
        const sql = yield* SqlClient.SqlClient;
        const threadId = asThreadId("thread-fresh-claude-native-history");
        const cwd = path.join(os.tmpdir(), "cafe-fresh-claude-native-history-fixture");
        yield* sql`
        INSERT INTO projection_threads (
          thread_id, project_id, title, branch, worktree_path,
          latest_turn_id, created_at, updated_at
        ) VALUES (
          ${threadId}, NULL, 'Fresh Claude history', NULL, NULL, NULL,
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
        )
      `;
        const session = yield* provider.startSession(threadId, {
          provider: CLAUDE_AGENT_DRIVER,
          providerInstanceId: claudeAgentInstanceId,
          threadId,
          cwd,
          runtimeMode: "approval-required",
          // A new native query has no resumable UUID before its first result.
          resumeCursor: { threadId },
        });
        const { turnId } = yield* provider.sendTurn({
          threadId,
          input: "Delegate",
          attachments: [],
        });
        const initialRoots = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM provider_subagent_history_roots
        WHERE thread_id = ${threadId}
      `;
        assert.deepEqual(initialRoots, [{ count: 0 }]);
        routing.claude.updateSession(threadId, (current) => ({
          ...current,
          subagentHistoryResumeCursor: { resume: CLAUDE_HISTORY_ROOT },
        }));
        const emitChild = (historyId?: string) =>
          routing.claude.emit({
            type: "task.progress",
            eventId: asEventId(historyId ? "claude-history-upgrade" : "claude-active-history"),
            provider: CLAUDE_AGENT_DRIVER,
            subagentRuntimeId: session.subagentRuntimeId,
            claudeSubagentHistorySessionId: CLAUDE_HISTORY_ROOT,
            createdAt: "2026-01-01T00:00:03.000Z",
            threadId,
            turnId,
            payload: {
              taskId: "claude-live-child",
              description: "Active exact child",
              subagent: {
                threadId: "claude-live-child",
                ...(historyId ? { historyId } : {}),
                status: "active",
              },
            },
          });
        emitChild();
        yield* advanceTestClock(50);
        const nativeRoot = Option.getOrThrow(
          yield* repository.getSubagentHistoryBinding({
            threadId,
            turnId,
            subagentId: "claude-live-child",
            historyId: null,
          }),
        );
        assert.deepEqual(nativeRoot.resumeCursor, { resume: CLAUDE_HISTORY_ROOT });
        routing.claude.readSubagentDetail.mockClear();
        routing.claude.startSession.mockClear();
        yield* provider.readSubagentDetail({ threadId, turnId, subagentId: "claude-live-child" });
        assert.deepEqual(routing.claude.readSubagentDetail.mock.calls[0], [
          threadId,
          "claude-live-child",
          { resumeCursor: { resume: CLAUDE_HISTORY_ROOT }, cwd },
        ]);

        // The root finishes while its child continues. Ordinary resumability and
        // checkpoint counts advance, but the child's immutable native root does
        // not; a later SDK-discovered Agent history id must still be retained.
        routing.claude.updateSession(threadId, (current) => ({
          ...current,
          status: "ready",
          activeTurnId: undefined,
          resumeCursor: { threadId, resume: CLAUDE_HISTORY_ROOT, turnCount: 9 },
        }));
        routing.claude.emit({
          type: "turn.completed",
          eventId: asEventId("claude-root-completed-child-active"),
          provider: CLAUDE_AGENT_DRIVER,
          subagentRuntimeId: session.subagentRuntimeId,
          createdAt: "2026-01-01T00:00:04.000Z",
          threadId,
          turnId,
          payload: {
            state: "completed",
            resumeCursor: { threadId, resume: CLAUDE_HISTORY_ROOT, turnCount: 9 },
          },
        });
        yield* advanceTestClock(50);
        assert.deepEqual(Option.getOrThrow(yield* directory.getBinding(threadId)).resumeCursor, {
          threadId,
          resume: CLAUDE_HISTORY_ROOT,
          turnCount: 9,
        });
        emitChild("claude-history-id");
        yield* advanceTestClock(50);
        yield* provider.readSubagentDetail({
          threadId,
          turnId,
          subagentId: "claude-live-child",
          historyId: "claude-history-id",
        });
        assert.deepEqual(routing.claude.readSubagentDetail.mock.calls[1], [
          threadId,
          "claude-live-child",
          {
            resumeCursor: { resume: CLAUDE_HISTORY_ROOT },
            cwd,
            historyId: "claude-history-id",
          },
        ]);
        assert.equal(routing.claude.startSession.mock.calls.length, 0);
      }),
  );

  it.effect("refuses Claude history capture from stale or mismatched native ownership", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const repository = yield* ProviderSessionRuntimeRepository;
      const sql = yield* SqlClient.SqlClient;
      const threadId = asThreadId("thread-fenced-claude-native-history");
      const cwd = path.join(os.tmpdir(), "cafe-fenced-claude-native-history-fixture");
      const otherRoot = "00000000-0000-4000-8000-000000000953";
      yield* sql`
        INSERT INTO projection_threads (
          thread_id, project_id, title, branch, worktree_path,
          latest_turn_id, created_at, updated_at
        ) VALUES (
          ${threadId}, NULL, 'Fenced Claude history', NULL, NULL, NULL,
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
        )
      `;
      const session = yield* provider.startSession(threadId, {
        provider: CLAUDE_AGENT_DRIVER,
        providerInstanceId: claudeAgentInstanceId,
        threadId,
        cwd,
        runtimeMode: "approval-required",
      });
      const { turnId } = yield* provider.sendTurn({ threadId, input: "Delegate", attachments: [] });
      const emit = (childId: string, runtimeId = session.subagentRuntimeId, root?: string) =>
        routing.claude.emit({
          type: "task.started",
          eventId: asEventId(`history-${childId}`),
          provider: CLAUDE_AGENT_DRIVER,
          subagentRuntimeId: runtimeId,
          ...(root ? { claudeSubagentHistorySessionId: root } : {}),
          createdAt: "2026-01-01T00:00:03.000Z",
          threadId,
          turnId,
          payload: {
            taskId: childId,
            description: "Exact child",
            subagent: { threadId: childId, status: "active" },
          },
        });
      const assertMissing = (subagentId: string) =>
        repository
          .getSubagentHistoryBinding({ threadId, turnId, subagentId, historyId: null })
          .pipe(
            Effect.tap((binding) => Effect.sync(() => assert.equal(Option.isNone(binding), true))),
          );
      emit("missing-root-stamp");
      emit(
        "wrong-runtime",
        SubagentRuntimeId.make("00000000-0000-4000-8000-000000000954"),
        CLAUDE_HISTORY_ROOT,
      );
      emit("wrong-event-root", session.subagentRuntimeId, otherRoot);
      yield* advanceTestClock(50);
      for (const child of ["missing-root-stamp", "wrong-runtime", "wrong-event-root"])
        yield* assertMissing(child);

      for (const [child, override] of [
        ["wrong-snapshot-account", { providerInstanceId: ProviderInstanceId.make("claude-other") }],
        [
          "wrong-snapshot-runtime",
          { subagentRuntimeId: SubagentRuntimeId.make("00000000-0000-4000-8000-000000000954") },
        ],
        ["wrong-snapshot-cwd", { cwd: path.join(cwd, "other") }],
        ["wrong-snapshot-driver", { provider: CODEX_DRIVER }],
      ] as const) {
        routing.claude.updateSession(threadId, () => ({ ...session, ...override }));
        emit(child, session.subagentRuntimeId, CLAUDE_HISTORY_ROOT);
        yield* advanceTestClock(50);
        yield* assertMissing(child);
      }
      routing.claude.updateSession(threadId, () => session);
      const inventoryStarted = yield* Deferred.make<void>();
      const stalledEventDelivered = yield* provider.streamEvents.pipe(
        Stream.filter((event) => event.eventId === asEventId("history-stalled-inventory")),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkChild,
      );
      routing.claude.listSessions.mockImplementationOnce(() =>
        Deferred.succeed(inventoryStarted, undefined).pipe(Effect.andThen(Effect.never)),
      );
      emit("stalled-inventory", session.subagentRuntimeId, CLAUDE_HISTORY_ROOT);
      yield* Deferred.await(inventoryStarted);
      // A hung in-process inventory cannot authorize history or indefinitely
      // park canonical lifecycle publication. Advance only its fixed five-
      // second production budget, not a broadened test deadline or retry.
      yield* advanceTestClock(5_000);
      yield* Fiber.join(stalledEventDelivered);
      yield* assertMissing("stalled-inventory");
      emit("original-root", session.subagentRuntimeId, CLAUDE_HISTORY_ROOT);
      yield* advanceTestClock(50);
      assert.equal(
        Option.isSome(
          yield* repository.getSubagentHistoryBinding({
            threadId,
            turnId,
            subagentId: "original-root",
            historyId: null,
          }),
        ),
        true,
      );
      // Native session changes can happen without a new query generation. The
      // event and snapshot agree here, but the already-frozen turn root must
      // still refuse a different native conversation for a second child.
      routing.claude.updateSession(threadId, (current) => ({
        ...current,
        subagentHistoryResumeCursor: { resume: otherRoot },
      }));
      emit("same-runtime-new-root", session.subagentRuntimeId, otherRoot);
      yield* advanceTestClock(50);
      yield* assertMissing("same-runtime-new-root");
      assert.deepEqual(
        Option.getOrThrow(
          yield* repository.getSubagentHistoryBinding({
            threadId,
            turnId,
            subagentId: "original-root",
            historyId: null,
          }),
        ).resumeCursor,
        { resume: CLAUDE_HISTORY_ROOT },
      );
    }),
  );

  it.effect(
    "keeps whitespace-variant child history tuples distinct at the provider detail boundary",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService;
        const runtimeRepository = yield* ProviderSessionRuntimeRepository;
        const sql = yield* SqlClient.SqlClient;
        const threadId = asThreadId("thread-opaque-subagent-detail");
        const turnId = asTurnId("turn-opaque-subagent-detail");
        yield* sql`
        INSERT INTO projection_threads (
          thread_id, project_id, title, branch, worktree_path,
          latest_turn_id, created_at, updated_at
        ) VALUES (
          ${threadId}, NULL, 'Opaque child detail fixture', NULL, NULL, NULL,
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
        )
      `;
        const cwd = path.join(os.tmpdir(), "cafe-opaque-subagent-detail-fixture");
        const session = yield* provider.startSession(threadId, {
          provider: CLAUDE_AGENT_DRIVER,
          providerInstanceId: claudeAgentInstanceId,
          threadId,
          cwd,
          runtimeMode: "approval-required",
        });
        const variants = [
          { subagentId: "child  exact", historyId: "history  exact" },
          { subagentId: " child  exact ", historyId: " history  exact " },
        ];
        // Both real durable rows exist. Successful reads must resolve the exact
        // selected tuple, not merely pass because a trimmed alias is absent.
        for (const variant of variants) {
          yield* runtimeRepository.upsertSubagentHistoryBinding({
            threadId,
            turnId,
            ...variant,
            providerName: CLAUDE_AGENT_DRIVER,
            providerInstanceId: claudeAgentInstanceId,
            resumeCursor: session.resumeCursor ?? null,
            cwd,
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          });
        }
        routing.claude.readSubagentDetail.mockClear();
        for (const [index, variant] of variants.entries()) {
          const detail = yield* provider.readSubagentDetail({ threadId, turnId, ...variant });
          assert.equal(detail.messages[0]?.text, `Assignment for ${variant.subagentId}`);
          assert.deepEqual(routing.claude.readSubagentDetail.mock.calls[index], [
            threadId,
            variant.subagentId,
            { resumeCursor: session.resumeCursor, cwd, historyId: variant.historyId },
          ]);
        }
        const mismatchedTuple = yield* Effect.exit(
          provider.readSubagentDetail({
            threadId,
            turnId,
            subagentId: variants[0]!.subagentId,
            historyId: variants[1]!.historyId,
          }),
        );
        assert.equal(mismatchedTuple._tag, "Failure");
        for (const invalid of [
          "",
          "x".repeat(513),
          "child\u0000",
          "child\n",
          "child\u007f",
          "child\u0085",
          "child\u061c",
          "child\u202e",
          "child\u2066",
        ]) {
          for (const field of ["subagentId", "historyId"] as const) {
            const denied = yield* Effect.exit(
              provider.readSubagentDetail({
                threadId,
                turnId,
                ...variants[0]!,
                [field]: invalid,
              }),
            );
            assert.equal(denied._tag, "Failure");
          }
        }
        assert.equal(routing.claude.readSubagentDetail.mock.calls.length, 2);
      }),
  );

  it.effect("rejects subagent detail reads for adapters without a verified child protocol", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("thread-unsupported-subagent-detail");
      yield* provider.startSession(threadId, {
        provider: TEST_DRIVER,
        providerInstanceId: ProviderInstanceId.make("testDriver"),
        threadId,
        cwd: "/tmp/project-unsupported-detail",
        runtimeMode: "full-access",
      });

      const { turnId } = yield* provider.sendTurn({
        threadId,
        input: "Run unsupported child",
        attachments: [],
      });
      routing.testDriver.emit({
        type: "task.started",
        eventId: asEventId("event-unsupported-subagent-detail"),
        provider: TEST_DRIVER,
        createdAt: "2026-01-01T00:00:04.000Z",
        threadId,
        turnId,
        payload: {
          taskId: "opaque-child",
          taskType: "subagent",
          description: "Unsupported child",
          subagent: { threadId: "opaque-child", status: "active" },
        },
      });
      yield* advanceTestClock(50);

      const result = yield* provider
        .readSubagentDetail({ threadId, turnId, subagentId: "opaque-child" })
        .pipe(Effect.exit);
      assert.equal(Exit.isFailure(result), true);
    }),
  );

  it.effect("lists only active persisted identities and rejects conflicting owners", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const directory = yield* ProviderSessionDirectory;
      const threadId = asThreadId("thread-binding-mismatch");
      const dormantThreadId = asThreadId("thread-dormant-status-binding");
      const resumeCursor = { opaque: "active-status-resume-cursor" };

      const session = yield* provider.startSession(threadId, {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId,
        cwd: "/tmp/project-binding-mismatch",
        runtimeMode: "full-access",
      });
      yield* directory.upsert({
        threadId: dormantThreadId,
        provider: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: claudeAgentInstanceId,
        runtimeMode: "full-access",
        resumeCursor: { opaque: "dormant-status-private-cursor" },
      });
      yield* directory.upsert({
        threadId,
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        runtimeMode: "approval-required",
        resumeCursor,
      });
      const nativeSessionWithoutCursor = { ...session };
      Reflect.deleteProperty(nativeSessionWithoutCursor, "resumeCursor");
      routing.codex.updateSession(threadId, () => nativeSessionWithoutCursor);

      // Status is an inventory of native-active sessions, not permission to
      // enumerate or hydrate dormant private history. Model a directory whose
      // unrelated storage is unavailable, while the exact live key remains
      // readable. The one-key budget also refuses duplicate hydration work;
      // the result below must still use the real persisted cursor and mode.
      let remainingBindingReads = 1;
      const originalGetBinding = directory.getBinding;
      const restorers: Array<() => void> = [];
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const restore of restorers.toReversed()) restore();
        }),
      );
      const enumeration = vi.spyOn(directory, "listThreadIds").mockImplementation(() =>
        Effect.sync(() => {
          assert.fail("Active session status must not enumerate dormant persisted identities.");
        }),
      );
      restorers.push(() => enumeration.mockRestore());
      const bindingRead = vi.spyOn(directory, "getBinding").mockImplementation((requestedId) =>
        Effect.sync(() => {
          assert.equal(requestedId, threadId, "Status must not read a dormant binding.");
          assert.isAbove(
            remainingBindingReads,
            0,
            "Status exhausted its live identity read budget.",
          );
          remainingBindingReads -= 1;
        }).pipe(Effect.andThen(originalGetBinding(requestedId))),
      );
      restorers.push(() => bindingRead.mockRestore());

      const sessions = yield* provider.listSessions();
      assert.deepEqual(
        sessions.map((active) => ({
          threadId: active.threadId,
          provider: active.provider,
          providerInstanceId: active.providerInstanceId,
          runtimeMode: active.runtimeMode,
          resumeCursor: active.resumeCursor,
        })),
        [
          {
            threadId,
            provider: ProviderDriverKind.make("codex"),
            providerInstanceId: codexInstanceId,
            runtimeMode: "approval-required",
            resumeCursor,
          },
        ],
      );

      yield* directory.upsert({
        threadId,
        provider: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: claudeAgentInstanceId,
        runtimeMode: "full-access",
      });

      remainingBindingReads = 1;
      const conflictingSessions = yield* provider.listSessions();
      assert.deepEqual(conflictingSessions, []);
      yield* directory.upsert({
        threadId,
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        runtimeMode: "full-access",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("stops stale sessions in other providers after a successful replacement start", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("thread-provider-replacement");

      const codexSession = yield* provider.startSession(threadId, {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId,
        cwd: "/tmp/project-provider-replacement",
        runtimeMode: "full-access",
      });

      routing.codex.stopSession.mockClear();
      routing.claude.stopSession.mockClear();

      const claudeSession = yield* provider.startSession(threadId, {
        provider: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: claudeAgentInstanceId,
        threadId,
        cwd: "/tmp/project-provider-replacement",
        runtimeMode: "full-access",
      });

      assert.equal(codexSession.provider, "codex");
      assert.equal(claudeSession.provider, "claudeAgent");
      assert.deepEqual(routing.codex.stopSession.mock.calls, [[threadId]]);
      assert.equal(routing.claude.stopSession.mock.calls.length, 0);

      const sessions = yield* provider.listSessions();
      assert.deepEqual(
        sessions
          .filter((session) => session.threadId === threadId)
          .map((session) => session.provider),
        ["claudeAgent"],
      );
    }),
  );

  it.effect(
    "persists explicit inheritance and cannot resurrect a reset numeric limit during recovery",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService;
        const directory = yield* ProviderSessionDirectory;
        const threadId = asThreadId("reset-concurrency-policy");
        const request = {
          provider: CODEX_DRIVER,
          providerInstanceId: codexInstanceId,
          threadId,
          runtimeMode: "full-access" as const,
        };
        yield* provider.startSession(threadId, { ...request, maxConcurrentSubagents: 4 });
        yield* provider.startSession(threadId, { ...request, maxConcurrentSubagents: null });
        assert.equal(
          (
            Option.getOrThrow(yield* directory.getBinding(threadId)).runtimePayload as Record<
              string,
              unknown
            >
          ).maxConcurrentSubagents,
          null,
        );
        yield* routing.codex.stopAll();
        routing.codex.startSession.mockClear();
        yield* provider.sendTurn({ threadId, input: "Resume once", attachments: [] });
        assert.equal(routing.codex.startSession.mock.calls.length, 1);
        assert.equal(routing.codex.startSession.mock.calls[0]?.[0].maxConcurrentSubagents, null);
      }),
  );

  it.effect(
    "persists context Reset and does not restore a former numeric override in recovery",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService;
        const directory = yield* ProviderSessionDirectory;
        const threadId = asThreadId("reset-context-policy");
        const request = {
          provider: CODEX_DRIVER,
          providerInstanceId: codexInstanceId,
          threadId,
          runtimeMode: "full-access" as const,
        };
        yield* provider.startSession(threadId, { ...request, codexContextWindowOverride: 500_000 });
        yield* provider.startSession(threadId, { ...request, codexContextWindowOverride: null });
        assert.equal(
          (
            Option.getOrThrow(yield* directory.getBinding(threadId)).runtimePayload as Record<
              string,
              unknown
            >
          ).codexContextWindowOverride,
          null,
        );
        yield* routing.codex.stopAll();
        routing.codex.startSession.mockClear();
        yield* provider.sendTurn({ threadId, input: "Resume once", attachments: [] });
        assert.equal(routing.codex.startSession.mock.calls.length, 1);
        assert.equal(
          routing.codex.startSession.mock.calls[0]?.[0].codexContextWindowOverride,
          null,
        );
      }),
  );

  it.effect(
    "persists adapter request proof without hydrating unknown sessions from saved context",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService;
        const directory = yield* ProviderSessionDirectory;
        const threadId = asThreadId("recorded-compaction-request");
        const original = routing.codex.startSession.getMockImplementation()!;
        for (const proof of [800_000, null, undefined]) {
          routing.codex.startSession.mockImplementationOnce((input) =>
            original(input).pipe(
              Effect.map((session) => {
                const recorded = {
                  ...session,
                  ...(proof !== undefined
                    ? {
                        subagentRuntimeId: SubagentRuntimeId.make(
                          "00000000-0000-4000-8000-000000000064",
                        ),
                      }
                    : {}),
                  ...(proof !== undefined ? { codexAutoCompactTokenLimit: proof } : {}),
                };
                routing.codex.updateSession(threadId, () => recorded);
                return recorded;
              }),
            ),
          );
          const opened = yield* provider.startSession(threadId, {
            provider: CODEX_DRIVER,
            providerInstanceId: codexInstanceId,
            threadId,
            runtimeMode: "full-access",
            codexContextWindowOverride: 800_000,
          });
          assert.equal(opened.codexAutoCompactTokenLimit, proof);
          const payload = Option.getOrThrow(yield* directory.getBinding(threadId))
            .runtimePayload as Record<string, unknown>;
          assert.equal(payload.codexAutoCompactTokenLimit, proof);
          assert.equal(Object.hasOwn(payload, "codexAutoCompactTokenLimit"), proof !== undefined);
          if (proof === 800_000) {
            const fork = yield* provider.forkSession({
              operationId: "request-proof-is-not-fork-authority",
              sourceThreadId: threadId,
              targetThreadId: asThreadId("request-proof-dormant-fork"),
              title: "Dormant fork",
            });
            assert.equal(Object.hasOwn(fork, "codexAutoCompactTokenLimit"), false);
            const forkPayload = Option.getOrThrow(yield* directory.getBinding(fork.targetThreadId))
              .runtimePayload as Record<string, unknown>;
            assert.equal(Object.hasOwn(forkPayload, "codexAutoCompactTokenLimit"), false);
          }
          const observed = (yield* provider.listSessions()).find(
            (session) => session.threadId === threadId,
          )!;
          assert.equal(observed.codexAutoCompactTokenLimit, proof);
        }
        yield* directory.upsert({
          threadId,
          provider: CODEX_DRIVER,
          providerInstanceId: codexInstanceId,
          runtimePayload: { codexAutoCompactTokenLimit: 800_000 },
        });
        const unknown = (yield* provider.listSessions()).find(
          (session) => session.threadId === threadId,
        )!;
        assert.equal(Object.hasOwn(unknown, "codexAutoCompactTokenLimit"), false);
        yield* routing.codex.stopAll();
        routing.codex.startSession.mockClear();
        yield* provider.sendTurn({ threadId, input: "Resume once", attachments: [] });
        assert.equal(routing.codex.startSession.mock.calls.length, 1);
        assert.equal(
          Object.hasOwn(routing.codex.startSession.mock.calls[0]![0], "codexAutoCompactTokenLimit"),
          false,
        );
        assert.equal(
          (yield* provider.listSessions()).find((session) => session.threadId === threadId)!
            .codexAutoCompactTokenLimit,
          undefined,
        );
      }),
  );

  it.effect("rejects malformed or non-Codex context requests before adapter delivery", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      routing.codex.startSession.mockClear();
      for (const value of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
        const threadId = asThreadId(`invalid-context-${value}`);
        const result = yield* provider
          .startSession(threadId, {
            provider: CODEX_DRIVER,
            providerInstanceId: codexInstanceId,
            threadId,
            runtimeMode: "full-access",
            codexContextWindowOverride: value,
          })
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(result));
      }
      assert.equal(routing.codex.startSession.mock.calls.length, 0);
      routing.claude.startSession.mockClear();
      const foreign = yield* provider
        .startSession(asThreadId("foreign-context"), {
          provider: CLAUDE_AGENT_DRIVER,
          providerInstanceId: claudeAgentInstanceId,
          threadId: asThreadId("foreign-context"),
          runtimeMode: "full-access",
          codexContextWindowOverride: 500_000,
        })
        .pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(foreign));
      assert.equal(routing.claude.startSession.mock.calls.length, 0);
    }),
  );

  it.effect(
    "does not borrow persisted context from a different driver's same account identifier",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService;
        const directory = yield* ProviderSessionDirectory;
        const threadId = asThreadId("context-former-driver");
        yield* directory.upsert({
          threadId,
          provider: CLAUDE_AGENT_DRIVER,
          providerInstanceId: codexInstanceId,
          runtimeMode: "full-access",
          status: "stopped",
          runtimePayload: { codexContextWindowOverride: 500_000 },
        });
        routing.codex.startSession.mockClear();
        yield* provider.startSession(threadId, {
          threadId,
          provider: CODEX_DRIVER,
          providerInstanceId: codexInstanceId,
          runtimeMode: "full-access",
        });
        assert.equal(routing.codex.startSession.mock.calls.length, 1);
        assert.equal(
          routing.codex.startSession.mock.calls[0]?.[0].codexContextWindowOverride,
          undefined,
        );
      }),
  );

  it.effect(
    "rejects invalid per-session concurrency policies before an adapter receives them",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService;
        routing.codex.startSession.mockClear();
        for (const limit of [0, 65, 1.5]) {
          const threadId = asThreadId(`invalid-concurrency-${limit}`);
          const result = yield* provider
            .startSession(threadId, {
              provider: CODEX_DRIVER,
              providerInstanceId: codexInstanceId,
              threadId,
              runtimeMode: "full-access",
              maxConcurrentSubagents: limit,
            })
            .pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(result));
        }
        assert.equal(routing.codex.startSession.mock.calls.length, 0);
      }),
  );

  it.effect("recovers stale sessions for sendTurn using persisted cwd", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;

      const initial = yield* provider.startSession(asThreadId("thread-1"), {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: asThreadId("thread-1"),
        cwd: "/tmp/project-send-turn",
        maxConcurrentSubagents: 4,
        runtimeMode: "full-access",
      });

      yield* routing.codex.stopAll();
      routing.codex.startSession.mockClear();
      routing.codex.sendTurn.mockClear();

      yield* provider.sendTurn({
        threadId: initial.threadId,
        input: "resume",
        attachments: [],
      });

      assert.equal(routing.codex.startSession.mock.calls.length, 1);
      const resumedStartInput = routing.codex.startSession.mock.calls[0]?.[0];
      assert.equal(typeof resumedStartInput === "object" && resumedStartInput !== null, true);
      if (resumedStartInput && typeof resumedStartInput === "object") {
        const startPayload = resumedStartInput as {
          provider?: string;
          cwd?: string;
          resumeCursor?: unknown;
          threadId?: string;
          maxConcurrentSubagents?: number | null;
        };
        assert.equal(startPayload.provider, "codex");
        assert.equal(startPayload.cwd, "/tmp/project-send-turn");
        assert.equal(startPayload.maxConcurrentSubagents, 4);
        assert.deepEqual(startPayload.resumeCursor, initial.resumeCursor);
        assert.equal(startPayload.threadId, initial.threadId);
      }
      assert.equal(routing.codex.sendTurn.mock.calls.length, 1);
    }),
  );

  it.effect("recovers stale claudeAgent sessions for sendTurn using persisted cwd", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;

      const initial = yield* provider.startSession(asThreadId("thread-claude-send-turn"), {
        provider: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: claudeAgentInstanceId,
        threadId: asThreadId("thread-claude-send-turn"),
        cwd: "/tmp/project-claude-send-turn",
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-opus-4-6",
          [{ id: "effort", value: "max" }],
        ),
        runtimeMode: "full-access",
      });

      yield* routing.claude.stopAll();
      routing.claude.startSession.mockClear();
      routing.claude.sendTurn.mockClear();

      yield* provider.sendTurn({
        threadId: initial.threadId,
        input: "resume with claude",
        attachments: [],
      });

      assert.equal(routing.claude.startSession.mock.calls.length, 1);
      const resumedStartInput = routing.claude.startSession.mock.calls[0]?.[0];
      assert.equal(typeof resumedStartInput === "object" && resumedStartInput !== null, true);
      if (resumedStartInput && typeof resumedStartInput === "object") {
        const startPayload = resumedStartInput as {
          provider?: string;
          cwd?: string;
          modelSelection?: unknown;
          resumeCursor?: unknown;
          threadId?: string;
        };
        assert.equal(startPayload.provider, "claudeAgent");
        assert.equal(startPayload.cwd, "/tmp/project-claude-send-turn");
        assert.deepEqual(
          startPayload.modelSelection,
          createModelSelection(ProviderInstanceId.make("claudeAgent"), "claude-opus-4-6", [
            { id: "effort", value: "max" },
          ]),
        );
        assert.deepEqual(startPayload.resumeCursor, initial.resumeCursor);
        assert.equal(startPayload.threadId, initial.threadId);
      }
      assert.equal(routing.claude.sendTurn.mock.calls.length, 1);
    }),
  );

  it.effect("persists runtime status transitions in provider_session_runtime", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const runtimeRepository = yield* ProviderSessionRuntimeRepository;

      const threadId = asThreadId("thread-runtime-status");
      const session = yield* provider.startSession(threadId, {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId,
        runtimeMode: "full-access",
      });
      yield* provider.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      const runningRuntime = yield* runtimeRepository.getByThreadId({
        threadId: session.threadId,
      });
      assert.equal(Option.isSome(runningRuntime), true);
      if (Option.isSome(runningRuntime)) {
        assert.equal(runningRuntime.value.status, "running");
        assert.deepEqual(runningRuntime.value.resumeCursor, session.resumeCursor);
        const payload = runningRuntime.value.runtimePayload;
        assert.equal(payload !== null && typeof payload === "object", true);
        if (payload !== null && typeof payload === "object" && !Array.isArray(payload)) {
          const runtimePayload = payload as {
            cwd: string;
            model: string | null;
            activeTurnId: string | null;
            lastError: string | null;
            lastRuntimeEvent: string | null;
            runtimeOwnerId: string;
            runtimeOwnerPid: number;
            runtimeOwnerStartedAt: string;
            runtimeOwnerHeartbeatAt: string;
          };
          assert.equal(runtimePayload.cwd, session.cwd);
          assert.equal(runtimePayload.model, null);
          assert.equal(runtimePayload.activeTurnId, `turn-${String(session.threadId)}`);
          assert.equal(runtimePayload.lastError, null);
          assert.equal(runtimePayload.lastRuntimeEvent, "provider.sendTurn");
          assert.match(runtimePayload.runtimeOwnerId, /^[0-9a-f-]{36}$/u);
          assert.equal(runtimePayload.runtimeOwnerPid, process.pid);
          assert.equal(Number.isNaN(Date.parse(runtimePayload.runtimeOwnerStartedAt)), false);
          assert.equal(Number.isNaN(Date.parse(runtimePayload.runtimeOwnerHeartbeatAt)), false);
        }
      }
    }),
  );

  for (const deliveryPriority of ["now", "next", "later"] as const) {
    it.effect(
      `fences ${deliveryPriority} steering against live account/runtime drift after admission`,
      () =>
        Effect.gen(function* () {
          const provider = yield* ProviderService;
          const threadId = asThreadId(`priority-binding-${deliveryPriority}`);
          const session = yield* provider.startSession(threadId, {
            provider: CLAUDE_AGENT_DRIVER,
            providerInstanceId: claudeAgentInstanceId,
            threadId,
            runtimeMode: "full-access",
          });
          const activeTurnId = asTurnId(`priority-turn-${deliveryPriority}`);
          const subagentRuntimeId = "b4613f5d-dd81-4c5d-a49f-8f51e331ef51";
          const admitted = {
            ...session,
            status: "running" as const,
            activeTurnId,
            subagentRuntimeId,
          };
          const expectedPrioritySession = {
            providerInstanceId: claudeAgentInstanceId,
            activeTurnId,
            subagentRuntimeId,
          };
          const request = {
            threadId,
            expectedTurnId: activeTurnId,
            deliveryPriority,
            expectedPrioritySession,
            input: "Bound guidance",
            attachments: [],
          };
          routing.claude.updateSession(threadId, () => admitted);
          if (deliveryPriority === "later") {
            // The tuple was captured at command admission. These replacements
            // model native state changing before the durable reactor reaches I/O.
            for (const changed of [
              { ...admitted, providerInstanceId: ProviderInstanceId.make("claude-other") },
              { ...admitted, provider: CODEX_DRIVER },
              { ...admitted, activeTurnId: asTurnId("replacement-turn") },
              { ...admitted, subagentRuntimeId: "a992f68b-fdb9-49b7-bc63-cc662b177b46" },
              { ...admitted, subagentRuntimeId: undefined },
              { ...admitted, status: "ready" as const },
            ]) {
              routing.claude.updateSession(threadId, () => changed);
              routing.claude.steerTurn.mockClear();
              const result = yield* Effect.exit(provider.steerTurn(request));
              assert.equal(result._tag, "Failure");
              assert.equal(routing.claude.steerTurn.mock.calls.length, 0);
            }
            routing.claude.updateSession(threadId, () => admitted);
            const { expectedPrioritySession: _omitted, ...unbound } = request;
            assert.equal((yield* Effect.exit(provider.steerTurn(unbound)))._tag, "Failure");
            assert.equal(
              (yield* Effect.exit(
                provider.steerTurn({ ...request, expectedTurnId: asTurnId("other-wire-turn") }),
              ))._tag,
              "Failure",
            );
            assert.equal(routing.claude.steerTurn.mock.calls.length, 0);
          }

          yield* provider.steerTurn(request);
          assert.equal(routing.claude.steerTurn.mock.calls.length, 1);
          assert.deepEqual(
            routing.claude.steerTurn.mock.calls[0]?.[0].expectedPrioritySession,
            expectedPrioritySession,
          );

          if (deliveryPriority === "later") {
            const legacyRequest = {
              ...request,
              expectedPrioritySession: { ...expectedPrioritySession, subagentRuntimeId: null },
            };
            routing.claude.steerTurn.mockClear();
            assert.equal((yield* Effect.exit(provider.steerTurn(legacyRequest)))._tag, "Failure");
            assert.equal(routing.claude.steerTurn.mock.calls.length, 0);
            routing.claude.updateSession(threadId, () => ({
              ...admitted,
              subagentRuntimeId: undefined,
            }));
            yield* provider.steerTurn(legacyRequest);
            assert.equal(routing.claude.steerTurn.mock.calls.length, 1);
          }

          // A regular start can discover an active query under the same service
          // lock. Preserve that existing fallback, but capture its live binding
          // and never borrow another selected account's priority.
          routing.claude.updateSession(threadId, () => admitted);
          routing.claude.steerTurn.mockClear();
          const send = {
            threadId,
            deliveryPriority,
            input: "Priority start raced active query",
            attachments: [],
            modelSelection: createModelSelection(claudeAgentInstanceId, "claude-fable-5-1"),
          };
          yield* provider.sendTurn(send);
          assert.equal(routing.claude.steerTurn.mock.calls.length, 1);
          assert.deepEqual(
            routing.claude.steerTurn.mock.calls[0]?.[0].expectedPrioritySession,
            expectedPrioritySession,
          );
          if (deliveryPriority === "later") {
            routing.claude.steerTurn.mockClear();
            assert.equal(
              (yield* Effect.exit(
                provider.sendTurn({
                  ...send,
                  modelSelection: createModelSelection(
                    ProviderInstanceId.make("claude-other"),
                    "claude-fable-5-1",
                  ),
                }),
              ))._tag,
              "Failure",
            );
            assert.equal(routing.claude.steerTurn.mock.calls.length, 0);
          }
        }),
    );
  }

  it.effect("routes live steering and preserves the expected active turn id", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const runtimeRepository = yield* ProviderSessionRuntimeRepository;

      const threadId = asThreadId("thread-runtime-steer");
      const session = yield* provider.startSession(threadId, {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId,
        runtimeMode: "full-access",
      });
      routing.codex.steerTurn.mockClear();
      const result = yield* provider.steerTurn({
        threadId: session.threadId,
        expectedTurnId: asTurnId("turn-active"),
        input: "adjust course",
        attachments: [],
      });

      assert.equal(result.turnId, asTurnId("turn-active"));
      assert.equal(routing.codex.steerTurn.mock.calls.length, 1);
      assert.deepEqual(routing.codex.steerTurn.mock.calls[0]?.[0], {
        threadId,
        expectedTurnId: asTurnId("turn-active"),
        input: "adjust course",
        attachments: [],
      });

      const runningRuntime = yield* runtimeRepository.getByThreadId({
        threadId: session.threadId,
      });
      assert.equal(Option.isSome(runningRuntime), true);
      if (Option.isSome(runningRuntime)) {
        const payload = runningRuntime.value.runtimePayload;
        assert.equal(payload !== null && typeof payload === "object", true);
        if (payload !== null && typeof payload === "object" && !Array.isArray(payload)) {
          const runtimePayload = payload as {
            activeTurnId: string | null;
            lastRuntimeEvent: string | null;
          };
          assert.equal(runtimePayload.activeTurnId, "turn-active");
          assert.equal(runtimePayload.lastRuntimeEvent, "provider.steerTurn");
        }
      }
    }),
  );

  it.effect("persists resume cursors emitted by runtime lifecycle events", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const runtimeRepository = yield* ProviderSessionRuntimeRepository;
      const threadId = asThreadId("thread-runtime-resume-cursor");
      const session = yield* provider.startSession(threadId, {
        provider: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: claudeAgentInstanceId,
        threadId,
        runtimeMode: "full-access",
      });
      yield* advanceTestClock(50);

      const resumeCursor = {
        threadId,
        resume: "550e8400-e29b-41d4-a716-446655440000",
        resumeSessionAt: "assistant-runtime-resume",
        turnCount: 1,
      };
      routing.claude.emit({
        type: "turn.completed",
        eventId: asEventId("evt-runtime-resume-cursor"),
        provider: ProviderDriverKind.make("claudeAgent"),
        subagentRuntimeId: session.subagentRuntimeId,
        createdAt: "2026-01-01T00:00:10.000Z",
        threadId: session.threadId,
        turnId: asTurnId("turn-runtime-resume-cursor"),
        payload: {
          state: "completed",
          resumeCursor,
        },
      });
      yield* advanceTestClock(50);

      const persisted = yield* runtimeRepository.getByThreadId({ threadId: session.threadId });
      assert.equal(Option.isSome(persisted), true);
      if (Option.isSome(persisted)) {
        assert.deepEqual(persisted.value.resumeCursor, resumeCursor);
      }
    }),
  );

  it.effect("reuses persisted resume cursor when startSession is called after a restart", () =>
    Effect.gen(function* () {
      const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
        Layer.provide(SqlitePersistenceTest),
      );
      const directoryLayer = ProviderSessionDirectoryLive.pipe(
        Layer.provideMerge(runtimeRepositoryLayer),
      );

      yield* Effect.gen(function* () {
        const firstClaude = makeFakeCodexAdapter(CLAUDE_AGENT_DRIVER);
        const firstProviderLayer = makeProviderServiceLive().pipe(
          Layer.provide(
            Layer.succeed(
              ProviderAdapterRegistry,
              makeAdapterRegistryMock({
                [ProviderDriverKind.make("claudeAgent")]: firstClaude.adapter,
              }),
            ),
          ),
          Layer.provide(defaultServerSettingsLayer),
          Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
        );

        const initial = yield* Effect.gen(function* () {
          const provider = yield* ProviderService;
          return yield* provider.startSession(asThreadId("thread-claude-start"), {
            provider: ProviderDriverKind.make("claudeAgent"),
            providerInstanceId: claudeAgentInstanceId,
            threadId: asThreadId("thread-claude-start"),
            cwd: "/tmp/project-claude-start",
            runtimeMode: "full-access",
          });
        }).pipe(Effect.provide(firstProviderLayer));

        yield* Effect.gen(function* () {
          const provider = yield* ProviderService;
          yield* provider.listSessions();
        }).pipe(Effect.provide(firstProviderLayer));

        const secondClaude = makeFakeCodexAdapter(CLAUDE_AGENT_DRIVER);
        const secondProviderLayer = makeProviderServiceLive().pipe(
          Layer.provide(
            Layer.succeed(
              ProviderAdapterRegistry,
              makeAdapterRegistryMock({
                [ProviderDriverKind.make("claudeAgent")]: secondClaude.adapter,
              }),
            ),
          ),
          Layer.provide(defaultServerSettingsLayer),
          Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
        );

        secondClaude.startSession.mockClear();

        // Resume both with explicit cwd and with omitted cwd (reusing persisted cwd).
        for (const includeCwd of [true, false]) {
          secondClaude.startSession.mockClear();
          yield* Effect.gen(function* () {
            const provider = yield* ProviderService;
            yield* provider.startSession(initial.threadId, {
              provider: ProviderDriverKind.make("claudeAgent"),
              providerInstanceId: claudeAgentInstanceId,
              threadId: initial.threadId,
              ...(includeCwd ? { cwd: "/tmp/project-claude-start" } : {}),
              runtimeMode: "full-access",
            });
          }).pipe(Effect.provide(secondProviderLayer));

          assert.equal(secondClaude.startSession.mock.calls.length, 1);
          const resumedStartInput = secondClaude.startSession.mock.calls[0]?.[0];
          assert.equal(typeof resumedStartInput === "object" && resumedStartInput !== null, true);
          if (resumedStartInput && typeof resumedStartInput === "object") {
            const startPayload = resumedStartInput as {
              provider?: string;
              cwd?: string;
              resumeCursor?: unknown;
              threadId?: string;
            };
            assert.equal(startPayload.provider, "claudeAgent");
            assert.equal(startPayload.cwd, "/tmp/project-claude-start");
            assert.deepEqual(startPayload.resumeCursor, initial.resumeCursor);
            assert.equal(startPayload.threadId, initial.threadId);
          }
        }
      }).pipe(Effect.provide(directoryLayer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("starts fresh when a persisted Codex resume cursor points at a missing rollout", () =>
    Effect.gen(function* () {
      const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
        Layer.provide(SqlitePersistenceTest),
      );
      const directoryLayer = ProviderSessionDirectoryLive.pipe(
        Layer.provideMerge(runtimeRepositoryLayer),
      );
      const threadId = asThreadId("thread-codex-missing-rollout");
      const staleResumeCursor = { threadId: "019ea1bf-c1d5-7800-9813-0ccf59d77847" };

      yield* Effect.gen(function* () {
        const directory = yield* ProviderSessionDirectory;
        yield* directory.upsert({
          threadId,
          provider: CODEX_DRIVER,
          providerInstanceId: codexInstanceId,
          runtimeMode: "full-access",
          status: "stopped",
          resumeCursor: staleResumeCursor,
          runtimePayload: {
            cwd: "/tmp/project-codex-rollout",
          },
        });

        const codex = makeFakeCodexAdapter(CODEX_DRIVER);
        codex.startSession.mockImplementationOnce((input: ProviderSessionStartInput) =>
          Effect.fail(
            new ProviderAdapterProcessError({
              provider: CODEX_DRIVER,
              threadId: input.threadId,
              detail:
                "failed to resolve rollout path `/tmp/rollout-019ea1bf-c1d5-7800-9813-0ccf59d77847.jsonl`: file does not exist",
            }),
          ),
        );

        const providerLayer = makeProviderServiceLive().pipe(
          Layer.provide(
            Layer.succeed(
              ProviderAdapterRegistry,
              makeAdapterRegistryMock({ [CODEX_DRIVER]: codex.adapter }),
            ),
          ),
          Layer.provide(defaultServerSettingsLayer),
          Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
        );

        const session = yield* Effect.gen(function* () {
          const provider = yield* ProviderService;
          return yield* provider.startSession(threadId, {
            provider: CODEX_DRIVER,
            providerInstanceId: codexInstanceId,
            threadId,
            runtimeMode: "full-access",
          });
        }).pipe(Effect.provide(providerLayer));

        assert.equal(session.provider, CODEX_DRIVER);
        assert.equal(codex.startSession.mock.calls.length, 2);
        assert.deepEqual(codex.startSession.mock.calls[0]?.[0].resumeCursor, staleResumeCursor);
        assert.equal("resumeCursor" in (codex.startSession.mock.calls[1]?.[0] ?? {}), false);

        const runtimeRepository = yield* ProviderSessionRuntimeRepository;
        const persisted = yield* runtimeRepository.getByThreadId({ threadId: session.threadId });
        assert.equal(Option.isSome(persisted), true);
        if (Option.isSome(persisted)) {
          assert.notDeepEqual(persisted.value.resumeCursor, staleResumeCursor);
        }
      }).pipe(Effect.provide(directoryLayer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "retries once without a persisted Codex cursor when legacy full resume exceeds the protocol bound",
    () =>
      Effect.gen(function* () {
        const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
          Layer.provide(SqlitePersistenceTest),
        );
        const directoryLayer = ProviderSessionDirectoryLive.pipe(
          Layer.provideMerge(runtimeRepositoryLayer),
        );
        const threadId = asThreadId("thread-codex-oversized-resume");
        const staleResumeCursor = { threadId: "019ea1bf-c1d5-7800-9813-0ccf59d77847" };

        yield* Effect.gen(function* () {
          const directory = yield* ProviderSessionDirectory;
          yield* directory.upsert({
            threadId,
            provider: CODEX_DRIVER,
            providerInstanceId: codexInstanceId,
            runtimeMode: "full-access",
            status: "stopped",
            resumeCursor: staleResumeCursor,
            runtimePayload: { cwd: "/tmp/project-codex-size" },
          });

          const codex = makeFakeCodexAdapter(CODEX_DRIVER);
          codex.startSession.mockImplementationOnce((input: ProviderSessionStartInput) =>
            Effect.fail(
              new ProviderAdapterProcessError({
                provider: CODEX_DRIVER,
                threadId: input.threadId,
                detail: "Codex resume response exceeded Cafe's bounded protocol input",
                cause: new CodexAppServerIncomingMessageTooLargeError({
                  maxBytes: 64 * 1024 * 1024,
                }),
              }),
            ),
          );
          const providerLayer = makeProviderServiceLive().pipe(
            Layer.provide(
              Layer.succeed(
                ProviderAdapterRegistry,
                makeAdapterRegistryMock({ [CODEX_DRIVER]: codex.adapter }),
              ),
            ),
            Layer.provide(defaultServerSettingsLayer),
            Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
          );

          const session = yield* Effect.gen(function* () {
            const provider = yield* ProviderService;
            return yield* provider.startSession(threadId, {
              provider: CODEX_DRIVER,
              providerInstanceId: codexInstanceId,
              threadId,
              runtimeMode: "full-access",
            });
          }).pipe(Effect.provide(providerLayer));

          assert.equal(session.provider, CODEX_DRIVER);
          assert.equal(codex.startSession.mock.calls.length, 2);
          assert.deepEqual(codex.startSession.mock.calls[0]?.[0].resumeCursor, staleResumeCursor);
          assert.equal("resumeCursor" in (codex.startSession.mock.calls[1]?.[0] ?? {}), false);
        }).pipe(Effect.provide(directoryLayer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("starts fresh when a persisted Claude resume cursor is rejected", () =>
    Effect.gen(function* () {
      const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
        Layer.provide(SqlitePersistenceTest),
      );
      const directoryLayer = ProviderSessionDirectoryLive.pipe(
        Layer.provideMerge(runtimeRepositoryLayer),
      );
      const threadId = asThreadId("thread-claude-rejected-resume");
      const staleResumeCursor = {
        threadId,
        resume: "550e8400-e29b-41d4-a716-446655440000",
        turnCount: 4,
      };

      yield* Effect.gen(function* () {
        const directory = yield* ProviderSessionDirectory;
        yield* directory.upsert({
          threadId,
          provider: CLAUDE_AGENT_DRIVER,
          providerInstanceId: claudeAgentInstanceId,
          runtimeMode: "full-access",
          status: "stopped",
          resumeCursor: staleResumeCursor,
          runtimePayload: {
            cwd: "/tmp/project-claude-rejected-resume",
          },
        });

        const claude = makeFakeCodexAdapter(CLAUDE_AGENT_DRIVER);
        claude.startSession.mockImplementationOnce((input: ProviderSessionStartInput) =>
          Effect.fail(
            new ProviderAdapterProcessError({
              provider: CLAUDE_AGENT_DRIVER,
              threadId: input.threadId,
              detail: "Claude Code process exited with code 1",
              cause: new Error(
                "No conversation found with session ID: 550e8400-e29b-41d4-a716-446655440000",
              ),
            }),
          ),
        );

        const providerLayer = makeProviderServiceLive().pipe(
          Layer.provide(
            Layer.succeed(
              ProviderAdapterRegistry,
              makeAdapterRegistryMock({ [CLAUDE_AGENT_DRIVER]: claude.adapter }),
            ),
          ),
          Layer.provide(defaultServerSettingsLayer),
          Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
        );

        const session = yield* Effect.gen(function* () {
          const provider = yield* ProviderService;
          return yield* provider.startSession(threadId, {
            provider: CLAUDE_AGENT_DRIVER,
            providerInstanceId: claudeAgentInstanceId,
            threadId,
            runtimeMode: "full-access",
          });
        }).pipe(Effect.provide(providerLayer));

        assert.equal(session.provider, CLAUDE_AGENT_DRIVER);
        assert.equal(claude.startSession.mock.calls.length, 2);
        assert.deepEqual(claude.startSession.mock.calls[0]?.[0].resumeCursor, staleResumeCursor);
        assert.equal("resumeCursor" in (claude.startSession.mock.calls[1]?.[0] ?? {}), false);

        const runtimeRepository = yield* ProviderSessionRuntimeRepository;
        const persisted = yield* runtimeRepository.getByThreadId({ threadId: session.threadId });
        assert.equal(Option.isSome(persisted), true);
        if (Option.isSome(persisted)) {
          assert.notDeepEqual(persisted.value.resumeCursor, staleResumeCursor);
        }
      }).pipe(Effect.provide(directoryLayer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("recovers stale Claude sendTurn sessions by dropping rejected resume cursors", () =>
    Effect.gen(function* () {
      const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
        Layer.provide(SqlitePersistenceTest),
      );
      const directoryLayer = ProviderSessionDirectoryLive.pipe(
        Layer.provideMerge(runtimeRepositoryLayer),
      );
      const threadId = asThreadId("thread-claude-send-rejected-resume");
      const staleResumeCursor = {
        threadId,
        resume: "650e8400-e29b-41d4-a716-446655440000",
        turnCount: 6,
      };

      yield* Effect.gen(function* () {
        const directory = yield* ProviderSessionDirectory;
        yield* directory.upsert({
          threadId,
          provider: CLAUDE_AGENT_DRIVER,
          providerInstanceId: claudeAgentInstanceId,
          runtimeMode: "full-access",
          status: "stopped",
          resumeCursor: staleResumeCursor,
          runtimePayload: {
            cwd: "/tmp/project-claude-send-rejected-resume",
          },
        });

        const claude = makeFakeCodexAdapter(CLAUDE_AGENT_DRIVER);
        claude.startSession.mockImplementationOnce((input: ProviderSessionStartInput) =>
          Effect.fail(
            new ProviderAdapterProcessError({
              provider: CLAUDE_AGENT_DRIVER,
              threadId: input.threadId,
              detail: "No message found with message.uuid of: assistant-99",
            }),
          ),
        );

        const providerLayer = makeProviderServiceLive().pipe(
          Layer.provide(
            Layer.succeed(
              ProviderAdapterRegistry,
              makeAdapterRegistryMock({ [CLAUDE_AGENT_DRIVER]: claude.adapter }),
            ),
          ),
          Layer.provide(defaultServerSettingsLayer),
          Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
        );

        yield* Effect.gen(function* () {
          const provider = yield* ProviderService;
          yield* provider.sendTurn({
            threadId,
            input: "resume without stale Claude cursor",
            attachments: [],
          });
        }).pipe(Effect.provide(providerLayer));

        assert.equal(claude.startSession.mock.calls.length, 2);
        assert.deepEqual(claude.startSession.mock.calls[0]?.[0].resumeCursor, staleResumeCursor);
        assert.equal("resumeCursor" in (claude.startSession.mock.calls[1]?.[0] ?? {}), false);
        assert.equal(claude.sendTurn.mock.calls.length, 1);

        const runtimeRepository = yield* ProviderSessionRuntimeRepository;
        const persisted = yield* runtimeRepository.getByThreadId({ threadId });
        assert.equal(Option.isSome(persisted), true);
        if (Option.isSome(persisted)) {
          assert.notDeepEqual(persisted.value.resumeCursor, staleResumeCursor);
        }
      }).pipe(Effect.provide(directoryLayer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "treats explicit null resumeCursor as a fresh session without reusing or retaining stale persisted cursor",
    () =>
      Effect.gen(function* () {
        const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
          Layer.provide(SqlitePersistenceTest),
        );
        const directoryLayer = ProviderSessionDirectoryLive.pipe(
          Layer.provideMerge(runtimeRepositoryLayer),
        );
        const geminiDriver = ProviderDriverKind.make("gemini");
        const geminiInstanceId = ProviderInstanceId.make("gemini");
        const threadId = asThreadId("thread-gemini-explicit-fresh");

        yield* Effect.gen(function* () {
          const firstGemini = makeFakeCodexAdapter(geminiDriver);
          firstGemini.startSession.mockImplementation((input: ProviderSessionStartInput) =>
            Effect.succeed({
              provider: geminiDriver,
              providerInstanceId: geminiInstanceId,
              status: "ready" as const,
              runtimeMode: input.runtimeMode,
              ...(input.interactionMode ? { interactionMode: input.interactionMode } : {}),
              threadId: input.threadId,
              cwd: input.cwd,
              resumeCursor: {
                version: 1,
                instanceId: geminiInstanceId,
                threadId: input.threadId,
                cwd: input.cwd,
                sessionId: "gemini-old-session",
              },
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
            }),
          );
          const firstProviderLayer = makeProviderServiceLive().pipe(
            Layer.provide(
              Layer.succeed(
                ProviderAdapterRegistry,
                makeAdapterRegistryMock({ [geminiDriver]: firstGemini.adapter }),
              ),
            ),
            Layer.provide(defaultServerSettingsLayer),
            Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
          );

          yield* Effect.gen(function* () {
            const provider = yield* ProviderService;
            yield* provider.startSession(threadId, {
              provider: geminiDriver,
              providerInstanceId: geminiInstanceId,
              threadId,
              cwd: "/tmp/project-gemini-old",
              interactionMode: "gemini-bypass",
              runtimeMode: "full-access",
            });
          }).pipe(Effect.provide(firstProviderLayer));

          const secondGemini = makeFakeCodexAdapter(geminiDriver);
          secondGemini.startSession.mockImplementation((input: ProviderSessionStartInput) =>
            Effect.succeed({
              provider: geminiDriver,
              providerInstanceId: geminiInstanceId,
              status: "ready" as const,
              runtimeMode: input.runtimeMode,
              ...(input.interactionMode ? { interactionMode: input.interactionMode } : {}),
              threadId: input.threadId,
              cwd: input.cwd,
              createdAt: "2026-01-01T00:00:05.000Z",
              updatedAt: "2026-01-01T00:00:05.000Z",
            }),
          );
          const secondProviderLayer = makeProviderServiceLive().pipe(
            Layer.provide(
              Layer.succeed(
                ProviderAdapterRegistry,
                makeAdapterRegistryMock({ [geminiDriver]: secondGemini.adapter }),
              ),
            ),
            Layer.provide(defaultServerSettingsLayer),
            Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
          );

          const directory = yield* ProviderSessionDirectory;
          const bindingAfterFresh = yield* Effect.gen(function* () {
            const provider = yield* ProviderService;
            yield* provider.startSession(threadId, {
              provider: geminiDriver,
              providerInstanceId: geminiInstanceId,
              threadId,
              cwd: "/tmp/project-gemini-moved",
              resumeCursor: null,
              interactionMode: "gemini-bypass",
              runtimeMode: "full-access",
            });
            return yield* directory.getBinding(threadId);
          }).pipe(Effect.provide(secondProviderLayer));

          assert.equal(secondGemini.startSession.mock.calls.length, 1);
          const freshStartInput = secondGemini.startSession.mock.calls[0]?.[0];
          assert.equal(freshStartInput?.cwd, "/tmp/project-gemini-moved");
          assert.equal("resumeCursor" in (freshStartInput ?? {}), false);
          assert.equal(Option.isSome(bindingAfterFresh), true);
          if (Option.isSome(bindingAfterFresh)) {
            assert.equal(bindingAfterFresh.value.resumeCursor, null);
            assert.deepInclude(bindingAfterFresh.value.runtimePayload as Record<string, unknown>, {
              cwd: "/tmp/project-gemini-moved",
            });
          }
        }).pipe(Effect.provide(directoryLayer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

const fanout = makeProviderServiceLayer();
fanout.layer("ProviderServiceLive fanout", (it) => {
  beforeEach(fanout.reset);

  it.effect("fences late lifecycle events while quiescing every adapter for hard delete", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const directory = yield* ProviderSessionDirectory;
      const threadId = asThreadId("thread-hard-delete-event-fence");
      yield* provider.startSession(threadId, {
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        threadId,
        runtimeMode: "full-access",
      });
      // A stale adapter instance can still own the immutable Cafe thread id
      // after a provider switch. Permanent deletion must stop it too.
      yield* fanout.claude.startSession({
        provider: CLAUDE_AGENT_DRIVER,
        providerInstanceId: claudeAgentInstanceId,
        threadId,
        runtimeMode: "full-access",
      });

      const received: Array<ProviderRuntimeEvent> = [];
      const consumer = yield* Stream.runForEach(provider.streamEvents, (event) =>
        Effect.sync(() => {
          received.push(event);
        }),
      ).pipe(Effect.forkChild);
      yield* advanceTestClock(50);

      yield* provider.quiesceThreadForHardDelete({ threadId });
      yield* directory.remove(threadId);
      fanout.codex.emit({
        type: "session.exited",
        eventId: asEventId("evt-late-after-hard-delete"),
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        createdAt: "2026-01-01T00:00:10.000Z",
        threadId,
        payload: { reason: "late provider shutdown event" },
      });
      yield* advanceTestClock(50);

      assert.equal(fanout.codex.stopSession.mock.calls.length, 1);
      assert.equal(fanout.claude.stopSession.mock.calls.length, 1);
      assert.isFalse(received.some((event) => event.eventId === "evt-late-after-hard-delete"));
      assert.isTrue(Option.isNone(yield* directory.getBinding(threadId)));
      yield* Fiber.interrupt(consumer);
    }),
  );

  it.effect("waits for an acknowledged turn mutation before permanently retiring the thread", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("thread-hard-delete-concurrent-send");
      yield* provider.startSession(threadId, {
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        threadId,
        runtimeMode: "full-access",
      });

      const sendStarted = yield* Deferred.make<void>();
      const releaseSend = yield* Deferred.make<void>();
      fanout.codex.sendTurn.mockImplementationOnce((input) =>
        Deferred.succeed(sendStarted, undefined).pipe(
          Effect.andThen(Deferred.await(releaseSend)),
          Effect.as({
            threadId: input.threadId,
            turnId: asTurnId("turn-concurrent-hard-delete"),
          }),
        ),
      );

      const sendFiber = yield* provider
        .sendTurn({ threadId, input: "work racing permanent deletion", attachments: [] })
        .pipe(Effect.forkChild);
      yield* Deferred.await(sendStarted);

      const quiesceFiber = yield* provider
        .quiesceThreadForHardDelete({ threadId })
        .pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      assert.equal(fanout.codex.stopSession.mock.calls.length, 0);

      yield* Deferred.succeed(releaseSend, undefined);
      yield* Fiber.join(sendFiber);
      yield* Fiber.join(quiesceFiber);
      assert.equal(fanout.codex.stopSession.mock.calls.length, 1);

      const rejected = yield* provider
        .sendTurn({ threadId, input: "must remain retired", attachments: [] })
        .pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(rejected));
      assert.equal(fanout.codex.sendTurn.mock.calls.length, 1);
    }),
  );

  it.effect("drops a stale owner-heartbeat write after permanent retirement", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const directory = yield* ProviderSessionDirectory;
      const threadId = asThreadId("thread-heartbeat-hard-delete-race");
      // Seed adapter and durable state directly so ProviderService's heartbeat
      // cache has no prior write for this live session and the next inventory
      // refresh is immediately due.
      yield* fanout.codex.startSession({
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        threadId,
        runtimeMode: "full-access",
      });
      const turnId = asTurnId("turn-heartbeat-hard-delete-race");
      fanout.codex.updateSession(threadId, (session) => ({
        ...session,
        status: "running",
        activeTurnId: turnId,
      }));
      yield* directory.upsert({
        threadId,
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        status: "running",
        runtimePayload: { activeTurnId: turnId },
      });
      const staleSessions = yield* fanout.codex.listSessions();
      const listStarted = yield* Deferred.make<void>();
      const releaseList = yield* Deferred.make<void>();
      fanout.codex.listSessions.mockImplementationOnce(() =>
        Deferred.succeed(listStarted, undefined).pipe(
          Effect.andThen(Deferred.await(releaseList)),
          Effect.as(staleSessions),
        ),
      );

      const listFiber = yield* provider.listSessions().pipe(Effect.forkChild);
      yield* Deferred.await(listStarted);
      yield* provider.quiesceThreadForHardDelete({ threadId });
      yield* directory.remove(threadId);
      yield* Deferred.succeed(releaseList, undefined);
      yield* Fiber.join(listFiber);

      assert.isTrue(Option.isNone(yield* directory.getBinding(threadId)));
    }),
  );

  it.effect("persists stopped runtime state when an adapter session exits", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const runtimeRepository = yield* ProviderSessionRuntimeRepository;
      const threadId = asThreadId("thread-session-exited");
      const session = yield* provider.startSession(threadId, {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId,
        runtimeMode: "full-access",
      });

      yield* provider.sendTurn({
        threadId: session.threadId,
        input: "before exit",
        attachments: [],
      });
      yield* advanceTestClock(50);

      fanout.codex.emit({
        type: "session.exited",
        eventId: asEventId("evt-session-exited"),
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:10.000Z",
        threadId: session.threadId,
        payload: {
          reason: "Codex App Server exited with code 1.",
        },
      });
      yield* advanceTestClock(50);

      const persisted = yield* runtimeRepository.getByThreadId({ threadId: session.threadId });
      assert.equal(Option.isSome(persisted), true);
      if (Option.isNone(persisted)) {
        return;
      }

      assert.equal(persisted.value.status, "stopped");
      const runtimePayload = persisted.value.runtimePayload as Record<string, unknown>;
      assert.equal(runtimePayload.activeTurnId, null);
      assert.equal(runtimePayload.lastRuntimeEvent, "session.exited");
      assert.equal(runtimePayload.lastRuntimeEventAt, "2026-01-01T00:00:10.000Z");
    }),
  );

  it.effect("keeps subscriber delivery ordered and isolates failing subscribers", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const session = yield* provider.startSession(asThreadId("thread-1"), {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: asThreadId("thread-1"),
        runtimeMode: "full-access",
      });

      const receivedByHealthy: Array<ProviderRuntimeEvent> = [];
      const expectedEventIds = new Set<string>(["evt-ordered-1", "evt-ordered-2", "evt-ordered-3"]);
      const healthyFiber = yield* Stream.take(provider.streamEvents, 3).pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => {
            receivedByHealthy.push(event);
          }),
        ),
        Effect.forkChild,
      );
      const failingFiber = yield* Stream.take(provider.streamEvents, 1).pipe(
        Stream.runForEach(() => Effect.fail("listener crash")),
        Effect.forkChild,
      );
      yield* advanceTestClock(50);

      const events: ReadonlyArray<LegacyProviderRuntimeEvent> = [
        {
          type: "tool.completed",
          eventId: asEventId("evt-ordered-1"),
          provider: ProviderDriverKind.make("codex"),
          createdAt: "2026-01-01T00:00:00.000Z",
          threadId: session.threadId,
          turnId: asTurnId("turn-1"),
          toolKind: "command",
          title: "Ran command",
          detail: "echo one",
        },
        {
          type: "message.delta",
          eventId: asEventId("evt-ordered-2"),
          provider: ProviderDriverKind.make("codex"),
          createdAt: "2026-01-01T00:00:00.000Z",
          threadId: session.threadId,
          turnId: asTurnId("turn-1"),
          delta: "hello",
        },
        {
          type: "turn.completed",
          eventId: asEventId("evt-ordered-3"),
          provider: ProviderDriverKind.make("codex"),
          createdAt: "2026-01-01T00:00:00.000Z",
          threadId: session.threadId,
          turnId: asTurnId("turn-1"),
          status: "completed",
        },
      ];

      for (const event of events) {
        fanout.codex.emit(event);
      }
      const failingResult = yield* Effect.result(Fiber.join(failingFiber));
      assert.equal(failingResult._tag, "Failure");
      yield* Fiber.join(healthyFiber);

      const ordered = receivedByHealthy
        .filter((event) => expectedEventIds.has(event.eventId))
        .slice(0, 3);
      assert.deepEqual(
        ordered.map((event) => event.eventId),
        ["evt-ordered-1", "evt-ordered-2", "evt-ordered-3"],
      );
      assert.equal(
        ordered.some(
          (entry) =>
            entry.type === "turn.completed" && entry.providerInstanceId === codexInstanceId,
        ),
        true,
      );
    }),
  );

  it.effect("continues adapter event fanout after one malformed source event", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const session = yield* provider.startSession(asThreadId("thread-fanout-resilience"), {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: asThreadId("thread-fanout-resilience"),
        runtimeMode: "full-access",
      });

      const receivedRef = yield* Ref.make<Array<ProviderRuntimeEvent>>([]);
      const consumer = yield* Stream.runForEach(provider.streamEvents, (event) =>
        Ref.update(receivedRef, (current) => [...current, event]),
      ).pipe(Effect.forkChild);
      yield* advanceTestClock(50);

      // This event carries a conflicting providerInstanceId for the adapter
      // that emitted it. It must be logged and discarded, not allowed to kill
      // the adapter subscription for future valid events from the same session.
      fanout.codex.emit({
        type: "turn.completed",
        eventId: asEventId("evt-fanout-malformed"),
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: ProviderInstanceId.make("codex-other"),
        createdAt: "2026-01-01T00:00:00.000Z",
        threadId: session.threadId,
        turnId: asTurnId("turn-1"),
        status: "completed",
      } as unknown as LegacyProviderRuntimeEvent);

      fanout.codex.emit({
        type: "turn.completed",
        eventId: asEventId("evt-fanout-valid-after-malformed"),
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:01.000Z",
        threadId: session.threadId,
        turnId: asTurnId("turn-1"),
        status: "completed",
      });
      yield* advanceTestClock(50);

      const received = yield* Ref.get(receivedRef);
      yield* Fiber.interrupt(consumer);

      assert.deepEqual(
        received.map((event) => event.eventId),
        [asEventId("evt-fanout-valid-after-malformed")],
      );
    }),
  );

  it.effect("restarts a current adapter event subscription after the stream ends", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const session = yield* provider.startSession(asThreadId("thread-stream-restart"), {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: asThreadId("thread-stream-restart"),
        runtimeMode: "full-access",
      });

      const receivedFiber = yield* Stream.take(provider.streamEvents, 1).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* advanceTestClock(50);

      fanout.codex.replaceEventStream();
      yield* advanceTestClock(600);

      fanout.codex.emit({
        type: "turn.completed",
        eventId: asEventId("evt-after-stream-restart"),
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:01.000Z",
        threadId: session.threadId,
        turnId: asTurnId("turn-1"),
        status: "completed",
      });

      const received = Array.from(yield* Fiber.join(receivedFiber));
      assert.deepEqual(
        received.map((event) => event.eventId),
        [asEventId("evt-after-stream-restart")],
      );
    }),
  );

  it.effect("records provider metrics with the routed provider label", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;

      const session = yield* provider.startSession(asThreadId("thread-metrics"), {
        provider: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: claudeAgentInstanceId,
        threadId: asThreadId("thread-metrics"),
        cwd: "/tmp/project",
        runtimeMode: "full-access",
      });

      yield* provider.interruptTurn({ threadId: session.threadId });
      yield* provider.respondToRequest({
        threadId: session.threadId,
        requestId: asRequestId("req-metrics-1"),
        decision: "accept",
      });
      yield* provider.respondToUserInput({
        threadId: session.threadId,
        requestId: asRequestId("req-metrics-2"),
        answers: {
          sandbox_mode: "workspace-write",
        },
      });
      yield* provider.rollbackConversation({
        threadId: session.threadId,
        numTurns: 1,
      });
      yield* provider.stopSession({ threadId: session.threadId });

      const snapshots = yield* Metric.snapshot;

      assert.equal(
        hasMetricSnapshot(snapshots, "t3_provider_turns_total", {
          provider: ProviderDriverKind.make("claudeAgent"),
          operation: "interrupt",
          outcome: "success",
        }),
        true,
      );
      assert.equal(
        hasMetricSnapshot(snapshots, "t3_provider_turns_total", {
          provider: ProviderDriverKind.make("claudeAgent"),
          operation: "approval-response",
          outcome: "success",
        }),
        true,
      );
      assert.equal(
        hasMetricSnapshot(snapshots, "t3_provider_turns_total", {
          provider: ProviderDriverKind.make("claudeAgent"),
          operation: "user-input-response",
          outcome: "success",
        }),
        true,
      );
      assert.equal(
        hasMetricSnapshot(snapshots, "t3_provider_turns_total", {
          provider: ProviderDriverKind.make("claudeAgent"),
          operation: "rollback",
          outcome: "success",
        }),
        true,
      );
      assert.equal(
        hasMetricSnapshot(snapshots, "t3_provider_sessions_total", {
          provider: ProviderDriverKind.make("claudeAgent"),
          operation: "stop",
          outcome: "success",
        }),
        true,
      );
    }),
  );

  it.effect(
    "records sendTurn metrics with the resolved provider when modelSelection is omitted",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService;

        const session = yield* provider.startSession(asThreadId("thread-send-metrics"), {
          provider: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: claudeAgentInstanceId,
          threadId: asThreadId("thread-send-metrics"),
          cwd: "/tmp/project-send-metrics",
          runtimeMode: "full-access",
        });

        yield* provider.sendTurn({
          threadId: session.threadId,
          input: "hello",
          attachments: [],
        });

        const snapshots = yield* Metric.snapshot;

        assert.equal(
          hasMetricSnapshot(snapshots, "t3_provider_turns_total", {
            provider: ProviderDriverKind.make("claudeAgent"),
            operation: "send",
            outcome: "success",
          }),
          true,
        );
        assert.equal(
          hasMetricSnapshot(snapshots, "t3_provider_turn_duration", {
            provider: ProviderDriverKind.make("claudeAgent"),
            operation: "send",
          }),
          true,
        );
      }),
  );
});

const validation = makeProviderServiceLayer();
validation.layer("ProviderServiceLive validation", (it) => {
  beforeEach(validation.reset);

  it.effect("rejects session starts without an explicit provider instance id", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;

      validation.codex.startSession.mockClear();
      const failure = yield* Effect.flip(
        provider.startSession(asThreadId("thread-missing-instance-id"), {
          provider: ProviderDriverKind.make("codex"),
          threadId: asThreadId("thread-missing-instance-id"),
          runtimeMode: "full-access",
        }),
      );

      assert.instanceOf(failure, ProviderValidationError);
      assert.include(failure.issue, "Provider instance id is required for provider 'codex'.");
      assert.equal(validation.codex.startSession.mock.calls.length, 0);
    }),
  );

  it.effect("rejects mismatched provider kind and provider instance id", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;

      validation.codex.startSession.mockClear();
      validation.claude.startSession.mockClear();
      const failure = yield* Effect.flip(
        provider.startSession(asThreadId("thread-instance-mismatch"), {
          provider: ProviderDriverKind.make("codex"),
          providerInstanceId: claudeAgentInstanceId,
          threadId: asThreadId("thread-instance-mismatch"),
          runtimeMode: "full-access",
        }),
      );

      assert.instanceOf(failure, ProviderValidationError);
      assert.include(
        failure.issue,
        "Provider instance 'claudeAgent' belongs to driver 'claudeAgent', not 'codex'.",
      );
      assert.equal(validation.codex.startSession.mock.calls.length, 0);
      assert.equal(validation.claude.startSession.mock.calls.length, 0);
    }),
  );

  it.effect("returns ProviderValidationError for invalid input payloads", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;

      const failure = yield* Effect.result(
        provider.startSession(asThreadId("thread-validation"), {
          threadId: asThreadId("thread-validation"),
          provider: "invalid-provider",
          runtimeMode: "full-access",
        } as never),
      );

      assert.equal(failure._tag, "Failure");
      if (failure._tag !== "Failure") {
        return;
      }
      assert.equal(failure.failure._tag, "ProviderValidationError");
      if (failure.failure._tag !== "ProviderValidationError") {
        return;
      }
      assert.equal(failure.failure.operation, "ProviderService.startSession");
      assert.equal(failure.failure.issue.includes("invalid-provider"), true);
    }),
  );

  it.effect("accepts startSession when adapter has not emitted provider thread id yet", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const runtimeRepository = yield* ProviderSessionRuntimeRepository;

      validation.codex.startSession.mockImplementationOnce((input: ProviderSessionStartInput) =>
        Effect.sync(() => {
          const now = "2026-01-01T00:00:00.000Z";
          return {
            provider: ProviderDriverKind.make("codex"),
            status: "ready",
            threadId: input.threadId,
            runtimeMode: input.runtimeMode,
            cwd: input.cwd ?? process.cwd(),
            createdAt: now,
            updatedAt: now,
          } satisfies ProviderSession;
        }),
      );

      const session = yield* provider.startSession(asThreadId("thread-missing"), {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: asThreadId("thread-missing"),
        cwd: "/tmp/project",
        runtimeMode: "full-access",
      });

      assert.equal(session.threadId, asThreadId("thread-missing"));

      const runtime = yield* runtimeRepository.getByThreadId({
        threadId: session.threadId,
      });
      assert.equal(Option.isSome(runtime), true);
      if (Option.isSome(runtime)) {
        assert.equal(runtime.value.threadId, session.threadId);
      }
    }),
  );
});

it.effect("only redirects a matching manual send into an active Muse turn", () =>
  Effect.gen(function* () {
    const driver = ProviderDriverKind.make("muse");
    const instanceId = ProviderInstanceId.make("muse");
    const muse = makeFakeCodexAdapter(driver);
    const registry = makeAdapterRegistryMock({
      [driver]: {
        ...muse.adapter,
        capabilities: { ...muse.adapter.capabilities, liveSteer: "supported" },
      },
    });
    const layer = makeProviderServiceLive().pipe(
      Layer.provide(Layer.succeed(ProviderAdapterRegistry, registry)),
      Layer.provide(
        ProviderSessionDirectoryLive.pipe(
          Layer.provide(
            ProviderSessionRuntimeRepositoryLive.pipe(Layer.provide(SqlitePersistenceTest)),
          ),
        ),
      ),
      Layer.provide(defaultServerSettingsLayer),
      Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
    );
    yield* Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("muse-live");
      const modelSelection = {
        instanceId,
        model: "muse-ember-1.1",
        options: [{ id: "reasoningEffort", value: "high" }],
      };
      const activeTurnId = asTurnId("muse-root");
      yield* provider.startSession(threadId, {
        threadId,
        provider: driver,
        providerInstanceId: instanceId,
        runtimeMode: "full-access",
        interactionMode: "default",
        modelSelection,
      });
      const input = {
        threadId,
        modelSelection,
        input: "adjust course",
        messageId: MessageId.make("follow-up"),
        intentSequence: 41,
      };
      for (const variant of ["matching", "scheduled", "changed"]) {
        muse.updateSession(threadId, (current) => ({
          ...current,
          status: "running",
          activeTurnId,
          interactionMode: "default",
          model: modelSelection.model,
          modelSelection,
        }));
        muse.steerTurn.mockClear();
        yield* provider.sendTurn({
          ...input,
          ...(variant === "scheduled"
            ? { inputOrigin: "scheduled" as const }
            : variant === "changed"
              ? {
                  modelSelection: {
                    ...modelSelection,
                    options: [{ id: "reasoningEffort", value: "low" }],
                  },
                }
              : {}),
        });
        assert.equal(muse.steerTurn.mock.calls.length, variant === "matching" ? 1 : 0);
        if (variant === "matching")
          assert.deepInclude(muse.steerTurn.mock.calls[0]?.[0], {
            expectedTurnId: activeTurnId,
            intentSequence: 41,
            messageId: input.messageId,
          });
      }
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "routes active Gemini sendTurn through steerTurn when modelSelection options match and blocks changed options",
  () =>
    Effect.gen(function* () {
      const geminiDriver = ProviderDriverKind.make("gemini");
      const geminiInstanceId = ProviderInstanceId.make("gemini");
      const gemini = makeFakeCodexAdapter(geminiDriver);
      const registry = makeAdapterRegistryMock({
        [geminiDriver]: {
          ...gemini.adapter,
          capabilities: {
            ...gemini.adapter.capabilities,
            liveSteer: "supported",
          },
        },
      });
      const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
        Layer.provide(SqlitePersistenceTest),
      );
      const directoryLayer = ProviderSessionDirectoryLive.pipe(
        Layer.provide(runtimeRepositoryLayer),
      );
      const providerLayer = makeProviderServiceLive().pipe(
        Layer.provide(Layer.succeed(ProviderAdapterRegistry, registry)),
        Layer.provide(directoryLayer),
        Layer.provide(defaultServerSettingsLayer),
        Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
      );

      yield* Effect.gen(function* () {
        const provider = yield* ProviderService;
        const threadId = asThreadId("thread-gemini-active-options");
        const activeTurnId = asTurnId("turn-gemini-active");
        const activeSelection = {
          instanceId: geminiInstanceId,
          model: "gemini-4-neon",
          options: [{ id: "reasoningEffort", value: "high" }],
        };
        yield* provider.startSession(threadId, {
          provider: geminiDriver,
          providerInstanceId: geminiInstanceId,
          threadId,
          cwd: "/tmp/project",
          runtimeMode: "full-access",
          interactionMode: "gemini-bypass",
          modelSelection: activeSelection,
        });
        gemini.updateSession(threadId, (current) => ({
          ...current,
          status: "running",
          activeTurnId,
          interactionMode: "gemini-bypass",
          model: "gemini-4-neon",
          modelSelection: activeSelection,
        }));
        gemini.sendTurn.mockClear();
        gemini.steerTurn.mockClear();

        const steered = yield* provider.sendTurn({
          threadId,
          interactionMode: "gemini-bypass",
          modelSelection: activeSelection,
          input: "steer with matching effort",
          attachments: [],
        });
        assert.equal(steered.turnId, activeTurnId);
        assert.equal(steered.deliveryKind, "steer");
        assert.equal(gemini.steerTurn.mock.calls.length, 1);
        assert.equal(gemini.sendTurn.mock.calls.length, 0);

        gemini.steerTurn.mockClear();
        gemini.sendTurn.mockClear();

        yield* provider.sendTurn({
          threadId,
          interactionMode: "gemini-bypass",
          modelSelection: {
            instanceId: geminiInstanceId,
            model: "gemini-4-neon",
            options: [{ id: "reasoningEffort", value: "low" }],
          },
          input: "do not steer with changed effort",
          attachments: [],
        });
        assert.equal(gemini.steerTurn.mock.calls.length, 0);
        assert.equal(gemini.sendTurn.mock.calls.length, 1);
      }).pipe(Effect.provide(providerLayer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "preserves foreign runtimeOwnerId session bindings during restartProviderRuntime and runStopAll",
  () =>
    Effect.gen(function* () {
      const sqlLayer = SqlitePersistenceTest;
      const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
        Layer.provide(sqlLayer),
      );
      const directoryLayer = ProviderSessionDirectoryLive.pipe(
        Layer.provideMerge(runtimeRepositoryLayer),
      );
      const ownInstanceId = ProviderInstanceId.make("codex");
      const codex = makeFakeCodexAdapter(CODEX_DRIVER);
      const registry = makeAdapterRegistryMock({
        [CODEX_DRIVER]: codex.adapter,
      });
      const providerLayer = makeProviderServiceLive().pipe(
        Layer.provide(Layer.succeed(ProviderAdapterRegistry, registry)),
        Layer.provide(directoryLayer),
        Layer.provide(defaultServerSettingsLayer),
        Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
      );

      const ownThread = asThreadId("thread-own-daemon");
      const foreignThread = asThreadId("thread-foreign-daemon");

      // Scope 1: own daemon creates ownThread while a foreign daemon also owns foreignThread in SQLite.
      const sharedRuntime = yield* Effect.gen(function* () {
        const directory = yield* ProviderSessionDirectory;
        yield* directory.upsert({
          threadId: foreignThread,
          provider: CODEX_DRIVER,
          providerInstanceId: ownInstanceId,
          status: "running",
          runtimePayload: {
            cwd: "/tmp/project",
            runtimeOwnerId: "foreign-daemon-owner-id",
            runtimeOwnerPid: 999_999,
            runtimeOwnerStartedAt: "2026-01-01T00:00:00.000Z",
          },
        });

        yield* Effect.gen(function* () {
          const provider = yield* ProviderService;
          yield* provider.startSession(ownThread, {
            provider: CODEX_DRIVER,
            providerInstanceId: ownInstanceId,
            threadId: ownThread,
            cwd: "/tmp/project",
            runtimeMode: "full-access",
          });

          const restarted = yield* provider.restartProviderRuntime({
            instanceId: ownInstanceId,
          });
          assert.equal(restarted.stoppedSessionCount, 1);

          const foreignAfterRestart = Option.getOrThrow(yield* directory.getBinding(foreignThread));
          assert.equal(foreignAfterRestart.status, "running");

          // Start a second session owned by this ProviderService, then let Scope 2 close (runStopAll).
          yield* provider.startSession(ownThread, {
            provider: CODEX_DRIVER,
            providerInstanceId: ownInstanceId,
            threadId: ownThread,
            cwd: "/tmp/project",
            runtimeMode: "full-access",
          });
        }).pipe(Effect.provide(providerLayer));

        const ownAfterClose = Option.getOrThrow(yield* directory.getBinding(ownThread));
        const foreignAfterClose = Option.getOrThrow(yield* directory.getBinding(foreignThread));
        return {
          ownStatusAfterClose: ownAfterClose.status,
          foreignStatusAfterClose: foreignAfterClose.status,
        };
      }).pipe(Effect.provide(directoryLayer));

      assert.equal(sharedRuntime.ownStatusAfterClose, "stopped");
      assert.equal(sharedRuntime.foreignStatusAfterClose, "running");
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "Codex idle cleanup rejects stale activity and ownership before native retirement",
  () => {
    const fixture = makeReloadableProviderServiceFixture();
    const threadId = asThreadId("codex-idle-owner");
    const runtimeId = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000c01");
    let nativeIdle = false;
    const reapIdleSession = vi.fn((id: ThreadId, generation: SubagentRuntimeId) =>
      Effect.gen(function* () {
        if (!nativeIdle || generation !== runtimeId) return false;
        yield* fixture.codex.stopSession(id);
        return true;
      }),
    );
    return Effect.gen(function* () {
      const provider = yield* ProviderService;
      const directory = yield* ProviderSessionDirectory;
      yield* fixture.replace({
        ...fixture.codex.adapter,
        startSession: (input) =>
          fixture.codex.startSession(input).pipe(
            Effect.map((session) => {
              const opened = { ...session, subagentRuntimeId: runtimeId };
              fixture.codex.updateSession(input.threadId, () => opened);
              return opened;
            }),
          ),
        reapIdleSession,
      });
      yield* provider.startSession(threadId, {
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        threadId,
        runtimeMode: "full-access",
      });
      const binding = Option.getOrThrow(yield* directory.getBindingWithMetadata!(threadId));
      const request = {
        threadId,
        providerInstanceId: codexInstanceId,
        runtimeId,
        observedLastSeenAt: binding.lastSeenAt,
      };
      const reap = provider.reapIdleCodexSession!;
      for (const stale of [
        { ...request, providerInstanceId: claudeAgentInstanceId },
        { ...request, runtimeId: SubagentRuntimeId.make("00000000-0000-4000-8000-000000000c02") },
        { ...request, observedLastSeenAt: "1969-12-31T23:59:59.000Z" },
      ]) {
        assert.isFalse(yield* reap(stale));
      }
      assert.equal(reapIdleSession.mock.calls.length, 0);
      assert.isFalse(yield* reap(request));
      assert.deepEqual(reapIdleSession.mock.calls, [[threadId, runtimeId]]);
      assert.equal(Option.getOrThrow(yield* directory.getBinding(threadId)).status, "running");
      assert.isTrue(yield* fixture.codex.hasSession(threadId));

      nativeIdle = true;
      assert.isTrue(yield* reap(request));
      assert.isFalse(yield* fixture.codex.hasSession(threadId));
      const stopped = Option.getOrThrow(yield* directory.getBinding(threadId));
      assert.equal(stopped.status, "stopped");
      assert.deepEqual(stopped.resumeCursor, binding.resumeCursor);
    }).pipe(Effect.provide(fixture.layer));
  },
);

it.effect(
  "reapIdleSessionForDrain delegates exact runtimeId and expires the binding only when reaped",
  () =>
    Effect.gen(function* () {
      const runtimeId = SubagentRuntimeId.make("00000000-0000-4000-8000-0000000000c1");
      const wrongRuntimeId = SubagentRuntimeId.make("00000000-0000-4000-8000-0000000000c2");
      const ownInstanceId = ProviderInstanceId.make("claudeAgent");
      const claude = makeFakeCodexAdapter(CLAUDE_AGENT_DRIVER);
      const reapIdleSession = vi.fn((threadId: ThreadId, expectedRuntimeId: SubagentRuntimeId) =>
        Effect.gen(function* () {
          if (expectedRuntimeId !== runtimeId) {
            return false;
          }
          yield* claude.adapter.stopSession(threadId);
          return true;
        }),
      );
      const registry = makeAdapterRegistryMock({
        [CLAUDE_AGENT_DRIVER]: {
          ...claude.adapter,
          reapIdleSession,
        },
      });
      const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
        Layer.provide(SqlitePersistenceTest),
      );
      const directoryLayer = ProviderSessionDirectoryLive.pipe(
        Layer.provide(runtimeRepositoryLayer),
      );
      const providerLayer = makeProviderServiceLive().pipe(
        Layer.provide(Layer.succeed(ProviderAdapterRegistry, registry)),
        Layer.provideMerge(directoryLayer),
        Layer.provide(defaultServerSettingsLayer),
        Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
      );

      yield* Effect.gen(function* () {
        const provider = yield* ProviderService;
        const directory = yield* ProviderSessionDirectory;
        const threadId = asThreadId("thread-reap-for-drain");
        yield* provider.startSession(threadId, {
          provider: CLAUDE_AGENT_DRIVER,
          providerInstanceId: ownInstanceId,
          threadId,
          cwd: "/tmp/project",
          runtimeMode: "full-access",
        });

        assert.equal(
          yield* provider.reapIdleSessionForDrain!({
            threadId,
            providerInstanceId: ownInstanceId,
            runtimeId: wrongRuntimeId,
          }),
          false,
        );
        const stillLive = Option.getOrThrow(yield* directory.getBinding(threadId));
        assert.equal(stillLive.status, "running");

        assert.equal(
          yield* provider.reapIdleSessionForDrain!({
            threadId,
            providerInstanceId: ownInstanceId,
            runtimeId,
          }),
          true,
        );
        assert.equal(reapIdleSession.mock.calls.length, 2);
        const stoppedBinding = Option.getOrThrow(yield* directory.getBinding(threadId));
        assert.equal(stoppedBinding.status, "stopped");
      }).pipe(Effect.provide(providerLayer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

const geminiAcpFixture = fileURLToPath(
  new URL("../testUtils/geminiAcpFixture.cjs", import.meta.url),
);

function readNativeHomeScope(cursor: unknown): unknown {
  return cursor !== null &&
    typeof cursor === "object" &&
    !Array.isArray(cursor) &&
    "nativeHomeScope" in cursor
    ? cursor.nativeHomeScope
    : undefined;
}

it.live(
  "refuses foreign-home recovery and replaces stale cursors cleanly across Gemini native-home toggles",
  () =>
    Effect.gen(function* () {
      const native = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fs = yield* FileSystem.FileSystem;
      const config = yield* ServerConfig;
      const privateHome = yield* fs.makeTempDirectoryScoped({
        prefix: "cafecode-provider-service-gemini-home-",
      });
      const privateScope = geminiPrivateHomeScope(privateHome)!;
      const geminiInstanceId = ProviderInstanceId.make("gemini");
      const geminiDriver = ProviderDriverKind.make("gemini");
      const privateContinuationKey = `gemini:instance:gemini:home:${privateScope}`;
      const sharedContinuationKey = "gemini:instance:gemini";

      const fixtureSpawner = ChildProcessSpawner.make((command) => {
        if (command._tag !== "StandardCommand" || command.command !== process.execPath) {
          return native.spawn(command);
        }
        return native.spawn(
          ChildProcess.make(process.execPath, [geminiAcpFixture, ...command.args], {
            ...command.options,
            env: {
              ...command.options.env,
              CAFE_GEMINI_FIXTURE_NATIVE_VERSION: "1.5.16",
            },
          }),
        );
      });

      const settings = ProviderJsonSchema.decodeUnknownSync(GeminiSettings)({
        enabled: true,
        binaryPath: process.execPath,
      });
      const privateAdapter = yield* makeGeminiAdapter(settings, {
        instanceId: geminiInstanceId,
        nativeHome: privateHome,
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fixtureSpawner));
      const sharedAdapter = yield* makeGeminiAdapter(settings, {
        instanceId: geminiInstanceId,
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fixtureSpawner));

      let activeMode: "private" | "shared" = "private";
      const currentOwner = () =>
        activeMode === "private"
          ? { adapter: privateAdapter, continuationKey: privateContinuationKey }
          : { adapter: sharedAdapter, continuationKey: sharedContinuationKey };

      const baseRegistry = makeAdapterRegistryMock({
        [geminiDriver]: privateAdapter,
      });
      const registry: ProviderAdapterRegistryShape = {
        ...baseRegistry,
        getByInstance: (instanceId) =>
          instanceId === geminiInstanceId
            ? Effect.succeed(currentOwner().adapter)
            : baseRegistry.getByInstance(instanceId),
        getInstanceInfo: (instanceId) =>
          instanceId === geminiInstanceId
            ? Effect.succeed({
                instanceId: geminiInstanceId,
                driverKind: geminiDriver,
                displayName: "Gemini",
                enabled: true,
                continuationIdentity: {
                  driverKind: geminiDriver,
                  continuationKey: currentOwner().continuationKey,
                },
              })
            : baseRegistry.getInstanceInfo(instanceId),
        listInstances: () => Effect.succeed([geminiInstanceId]),
      };

      const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
        Layer.provide(SqlitePersistenceTest),
      );
      const directoryLayer = ProviderSessionDirectoryLive.pipe(
        Layer.provide(runtimeRepositoryLayer),
      );
      const providerLayer = makeProviderServiceLive().pipe(
        Layer.provide(Layer.succeed(ProviderAdapterRegistry, registry)),
        Layer.provideMerge(directoryLayer),
        Layer.provide(defaultServerSettingsLayer),
        Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
      );

      yield* Effect.gen(function* () {
        const provider = yield* ProviderService;
        const directory = yield* ProviderSessionDirectory;

        const threadId = asThreadId("thread-gemini-home-toggle");
        const startedPrivate = yield* provider.startSession(threadId, {
          provider: geminiDriver,
          providerInstanceId: geminiInstanceId,
          threadId,
          cwd: config.cwd,
          runtimeMode: "full-access",
          interactionMode: "gemini-bypass",
        });
        assert.equal(
          readPersistedBindingContinuationKey(
            Option.getOrThrow(yield* directory.getBinding(threadId)).runtimePayload,
          ),
          privateContinuationKey,
        );
        assert.equal(readNativeHomeScope(startedPrivate.resumeCursor), privateScope);

        // Toggle same instance to shared home and simulate the stopped runtime boundary.
        yield* provider.stopSession({ threadId });
        activeMode = "shared";

        // Recovery-based operations must refuse rather than opening an empty foreign-home session.
        const readFailure = yield* Effect.flip(provider.readThread!({ threadId }));
        assert.instanceOf(readFailure, ProviderValidationError);
        assert.include(readFailure.issue, "different native provider home");
        assert.equal(yield* sharedAdapter.hasSession(threadId), false);

        // Explicit foreign resumeCursor must still be rejected by GeminiAdapter.
        const explicitForeignFailure = yield* Effect.flip(
          provider.startSession(threadId, {
            provider: geminiDriver,
            providerInstanceId: geminiInstanceId,
            threadId,
            cwd: config.cwd,
            runtimeMode: "full-access",
            interactionMode: "gemini-bypass",
            resumeCursor: startedPrivate.resumeCursor,
          }),
        );
        assert.instanceOf(explicitForeignFailure, ProviderAdapterValidationError);
        assert.include(explicitForeignFailure.issue, "another native provider home");

        // Fresh start (resumeCursor: null) opens cleanly in shared home and updates cursor + key.
        const startedShared = yield* provider.startSession(threadId, {
          provider: geminiDriver,
          providerInstanceId: geminiInstanceId,
          threadId,
          cwd: config.cwd,
          runtimeMode: "full-access",
          interactionMode: "gemini-bypass",
          resumeCursor: null,
        });
        assert.isUndefined(readNativeHomeScope(startedShared.resumeCursor));
        const sharedBinding = Option.getOrThrow(yield* directory.getBinding(threadId));
        assert.equal(
          readPersistedBindingContinuationKey(sharedBinding.runtimePayload),
          sharedContinuationKey,
        );

        // Reverse toggle (shared -> private) with omitted resumeCursor ignores the stale shared cursor.
        yield* provider.stopSession({ threadId });
        activeMode = "private";
        const readReverseFailure = yield* Effect.flip(provider.readThread!({ threadId }));
        assert.instanceOf(readReverseFailure, ProviderValidationError);
        assert.include(readReverseFailure.issue, "different native provider home");

        const reopenedPrivate = yield* provider.startSession(threadId, {
          provider: geminiDriver,
          providerInstanceId: geminiInstanceId,
          threadId,
          cwd: config.cwd,
          runtimeMode: "full-access",
          interactionMode: "gemini-bypass",
        });
        assert.equal(readNativeHomeScope(reopenedPrivate.resumeCursor), privateScope);

        // Pre-fix legacy Gemini binding (nativeHomeScope without runtimePayload.continuationKey).
        const legacyThreadId = asThreadId("thread-gemini-legacy-home-toggle");
        yield* directory.upsert({
          threadId: legacyThreadId,
          provider: geminiDriver,
          providerInstanceId: geminiInstanceId,
          status: "stopped",
          resumeCursor: {
            version: 1,
            instanceId: geminiInstanceId,
            threadId: legacyThreadId,
            cwd: config.cwd,
            sessionId: "legacy-private-session",
            nativeHomeScope: privateScope,
          },
          runtimePayload: {
            cwd: config.cwd,
            interactionMode: "gemini-bypass",
          },
        });
        activeMode = "shared";
        const legacyReadFailure = yield* Effect.flip(
          provider.readThread!({ threadId: legacyThreadId }),
        );
        assert.instanceOf(legacyReadFailure, ProviderValidationError);
        assert.include(legacyReadFailure.issue, "different native provider home");

        const legacyRecovered = yield* provider.startSession(legacyThreadId, {
          provider: geminiDriver,
          providerInstanceId: geminiInstanceId,
          threadId: legacyThreadId,
          cwd: config.cwd,
          runtimeMode: "full-access",
          interactionMode: "gemini-bypass",
        });
        assert.isUndefined(readNativeHomeScope(legacyRecovered.resumeCursor));
        assert.equal(
          readPersistedBindingContinuationKey(
            Option.getOrThrow(yield* directory.getBinding(legacyThreadId)).runtimePayload,
          ),
          sharedContinuationKey,
        );
      }).pipe(Effect.provide(providerLayer));
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "cafecode-provider-service-gemini-test-",
        }).pipe(Layer.provideMerge(NodeServices.layer)),
      ),
    ),
);

it.effect(
  "persists continuationKey across stop, reloads on new home, and clears stale cursor when fresh session omits one",
  () =>
    Effect.gen(function* () {
      let continuationKey = "claude:home:/private";
      let returnUndefinedCursor = false;
      const claude = makeFakeCodexAdapter(CLAUDE_AGENT_DRIVER);
      const startSession = vi.fn((input: ProviderSessionStartInput) =>
        claude.adapter
          .startSession(input)
          .pipe(
            Effect.map((session) =>
              returnUndefinedCursor ? { ...session, resumeCursor: undefined } : session,
            ),
          ),
      );
      const baseRegistry = makeAdapterRegistryMock({
        [CLAUDE_AGENT_DRIVER]: { ...claude.adapter, startSession },
      });
      const registry: ProviderAdapterRegistryShape = {
        ...baseRegistry,
        getInstanceInfo: (instanceId) =>
          instanceId === claudeAgentInstanceId
            ? Effect.succeed({
                instanceId,
                driverKind: CLAUDE_AGENT_DRIVER,
                displayName: undefined,
                enabled: true,
                continuationIdentity: {
                  driverKind: CLAUDE_AGENT_DRIVER,
                  continuationKey,
                },
              })
            : baseRegistry.getInstanceInfo(instanceId),
      };
      const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
        Layer.provide(SqlitePersistenceTest),
      );
      const directoryLayer = ProviderSessionDirectoryLive.pipe(
        Layer.provide(runtimeRepositoryLayer),
      );
      const providerLayer = makeProviderServiceLive().pipe(
        Layer.provide(Layer.succeed(ProviderAdapterRegistry, registry)),
        Layer.provideMerge(directoryLayer),
        Layer.provide(defaultServerSettingsLayer),
        Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
      );

      yield* Effect.gen(function* () {
        const provider = yield* ProviderService;
        const directory = yield* ProviderSessionDirectory;
        const threadId = asThreadId("thread-claude-continuation-key");

        yield* provider.startSession(threadId, {
          provider: CLAUDE_AGENT_DRIVER,
          providerInstanceId: claudeAgentInstanceId,
          threadId,
          cwd: "/tmp/project",
          runtimeMode: "full-access",
        });
        yield* provider.stopSession({ threadId });

        const stopped = Option.getOrThrow(yield* directory.getBinding(threadId));
        assert.equal(
          readPersistedBindingContinuationKey(stopped.runtimePayload),
          "claude:home:/private",
        );
        assert.deepEqual(stopped.resumeCursor, { resume: CLAUDE_HISTORY_ROOT });

        // Rewind the saved row to what a version without CLAUDE_CONFIG_DIR in the
        // key wrote for an account that already had that override.
        assert.include(stopped.runtimePayload, {
          continuationKeyRevision: PROVIDER_CONTINUATION_KEY_REVISION,
        });
        yield* directory.upsert({
          threadId,
          provider: CLAUDE_AGENT_DRIVER,
          providerInstanceId: claudeAgentInstanceId,
          runtimePayload: { continuationKeyRevision: undefined },
        });
        const older = Option.getOrThrow(yield* directory.getBinding(threadId));
        assert.notProperty(older.runtimePayload, "continuationKeyRevision");
        assert.equal(
          readPersistedBindingContinuationKey(older.runtimePayload),
          "claude:home:/private",
        );
        continuationKey = "claude:home:/private:config:/work";
        const restart = {
          provider: CLAUDE_AGENT_DRIVER,
          providerInstanceId: claudeAgentInstanceId,
          threadId,
          cwd: "/tmp/project",
          runtimeMode: "full-access",
        } as const;
        yield* provider.startSession(threadId, restart);
        assert.deepEqual(startSession.mock.calls[1]?.[0].resumeCursor, {
          resume: CLAUDE_HISTORY_ROOT,
        });
        assert.equal(
          readPersistedBindingContinuationKey(
            Option.getOrThrow(yield* directory.getBinding(threadId)).runtimePayload,
          ),
          continuationKey,
        );
        yield* provider.stopSession({ threadId });

        // Now that the full key is saved, pointing the account at another
        // directory is a different native history.
        continuationKey = "claude:home:/private:config:/other";
        returnUndefinedCursor = true;

        yield* provider.startSession(threadId, {
          provider: CLAUDE_AGENT_DRIVER,
          providerInstanceId: claudeAgentInstanceId,
          threadId,
          cwd: "/tmp/project",
          runtimeMode: "full-access",
        });

        assert.isUndefined(startSession.mock.calls[2]?.[0].resumeCursor);
        const refreshed = Option.getOrThrow(yield* directory.getBinding(threadId));
        assert.equal(refreshed.resumeCursor, null);
        assert.equal(
          readPersistedBindingContinuationKey(refreshed.runtimePayload),
          "claude:home:/private:config:/other",
        );
      }).pipe(Effect.provide(providerLayer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "listSessions and getSession keep other chats healthy while one chat is mid-switch across providers",
  () =>
    Effect.gen(function* () {
      const codex = makeFakeCodexAdapter(CODEX_DRIVER);
      const claude = makeFakeCodexAdapter(CLAUDE_AGENT_DRIVER);
      const stopEntered = yield* Deferred.make<void>();
      const releaseStop = yield* Deferred.make<void>();
      const originalCodexStop = codex.adapter.stopSession;

      const registry = makeAdapterRegistryMock({
        [CODEX_DRIVER]: {
          ...codex.adapter,
          stopSession: (threadId) =>
            Deferred.succeed(stopEntered, undefined).pipe(
              Effect.andThen(Deferred.await(releaseStop)),
              Effect.andThen(originalCodexStop(threadId)),
            ),
        },
        [CLAUDE_AGENT_DRIVER]: claude.adapter,
      });

      const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
        Layer.provide(SqlitePersistenceTest),
      );
      const directoryLayer = ProviderSessionDirectoryLive.pipe(
        Layer.provide(runtimeRepositoryLayer),
      );
      const providerLayer = makeProviderServiceLive().pipe(
        Layer.provide(Layer.succeed(ProviderAdapterRegistry, registry)),
        Layer.provideMerge(directoryLayer),
        Layer.provide(defaultServerSettingsLayer),
        Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
      );

      yield* Effect.gen(function* () {
        const provider = yield* ProviderService;
        const threadA = asThreadId("thread-switch-a");
        const threadB = asThreadId("thread-other-b");

        yield* provider.startSession(threadA, {
          provider: CODEX_DRIVER,
          providerInstanceId: codexInstanceId,
          threadId: threadA,
          cwd: "/tmp/project-a",
          runtimeMode: "full-access",
        });
        yield* provider.startSession(threadB, {
          provider: CLAUDE_AGENT_DRIVER,
          providerInstanceId: claudeAgentInstanceId,
          threadId: threadB,
          cwd: "/tmp/project-b",
          runtimeMode: "full-access",
        });

        // Start switching chat A from Codex to Claude; pause inside Codex's
        // stopSession so both the old Codex session and new Claude session
        // exist simultaneously while A's persisted binding still points to Codex.
        const switchFiber = yield* provider
          .startSession(threadA, {
            provider: CLAUDE_AGENT_DRIVER,
            providerInstanceId: claudeAgentInstanceId,
            threadId: threadA,
            cwd: "/tmp/project-a",
            runtimeMode: "full-access",
          })
          .pipe(Effect.forkChild);

        yield* Deferred.await(stopEntered);
        yield* Effect.ensuring(
          Effect.gen(function* () {
            const midSwitchSessions = yield* provider.listSessions();
            const midSwitchB = midSwitchSessions.find((session) => session.threadId === threadB);
            assert.isDefined(midSwitchB);
            assert.equal(midSwitchB?.provider, CLAUDE_AGENT_DRIVER);
            assert.equal(midSwitchB?.providerInstanceId, claudeAgentInstanceId);

            const midSwitchAEntries = midSwitchSessions.filter(
              (session) => session.threadId === threadA,
            );
            assert.lengthOf(midSwitchAEntries, 1);
            assert.equal(midSwitchAEntries[0]?.provider, CODEX_DRIVER);
            assert.equal(midSwitchAEntries[0]?.providerInstanceId, codexInstanceId);

            const midSwitchGetA = yield* provider.getSession!(threadA);
            assert.equal(Option.isSome(midSwitchGetA), true);
            if (Option.isSome(midSwitchGetA)) {
              assert.equal(midSwitchGetA.value.provider, CODEX_DRIVER);
              assert.equal(midSwitchGetA.value.providerInstanceId, codexInstanceId);
            }

            // Raw live adapter inventory still sees both A's old and new sessions plus B.
            const midSwitchAllLive = yield* provider.listAllLiveSessions!();
            assert.lengthOf(
              midSwitchAllLive.filter((session) => session.threadId === threadA),
              2,
            );
            assert.isDefined(midSwitchAllLive.find((session) => session.threadId === threadB));
          }),
          Deferred.succeed(releaseStop, undefined),
        );

        // Release old Codex stop so the switch finishes and updates A's binding to Claude.
        yield* Fiber.join(switchFiber);

        const postSwitchSessions = yield* provider.listSessions();
        const postSwitchB = postSwitchSessions.find((session) => session.threadId === threadB);
        assert.isDefined(postSwitchB);
        assert.equal(postSwitchB?.provider, CLAUDE_AGENT_DRIVER);

        const postSwitchAEntries = postSwitchSessions.filter(
          (session) => session.threadId === threadA,
        );
        assert.lengthOf(postSwitchAEntries, 1);
        assert.equal(postSwitchAEntries[0]?.provider, CLAUDE_AGENT_DRIVER);
        assert.equal(postSwitchAEntries[0]?.providerInstanceId, claudeAgentInstanceId);

        const postSwitchGetA = yield* provider.getSession!(threadA);
        assert.equal(Option.isSome(postSwitchGetA), true);
        if (Option.isSome(postSwitchGetA)) {
          assert.equal(postSwitchGetA.value.provider, CLAUDE_AGENT_DRIVER);
          assert.equal(postSwitchGetA.value.providerInstanceId, claudeAgentInstanceId);
        }
      }).pipe(Effect.provide(providerLayer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "listSessions and getSession stay truthful when stopping the old provider fails during a switch",
  () =>
    Effect.gen(function* () {
      const codex = makeFakeCodexAdapter(CODEX_DRIVER);
      const claude = makeFakeCodexAdapter(CLAUDE_AGENT_DRIVER);
      const registry = makeAdapterRegistryMock({
        [CODEX_DRIVER]: {
          ...codex.adapter,
          stopSession: () =>
            Effect.fail(
              new ProviderAdapterRequestError({
                provider: CODEX_DRIVER,
                method: "stopSession",
                detail: "simulated stop failure",
              }),
            ),
        },
        [CLAUDE_AGENT_DRIVER]: claude.adapter,
      });

      const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
        Layer.provide(SqlitePersistenceTest),
      );
      const directoryLayer = ProviderSessionDirectoryLive.pipe(
        Layer.provide(runtimeRepositoryLayer),
      );
      const providerLayer = makeProviderServiceLive().pipe(
        Layer.provide(Layer.succeed(ProviderAdapterRegistry, registry)),
        Layer.provideMerge(directoryLayer),
        Layer.provide(defaultServerSettingsLayer),
        Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
      );

      yield* Effect.gen(function* () {
        const provider = yield* ProviderService;
        const threadA = asThreadId("thread-failed-stop-a");
        const threadB = asThreadId("thread-healthy-b");

        yield* provider.startSession(threadA, {
          provider: CODEX_DRIVER,
          providerInstanceId: codexInstanceId,
          threadId: threadA,
          cwd: "/tmp/project-a",
          runtimeMode: "full-access",
        });
        yield* provider.startSession(threadB, {
          provider: CLAUDE_AGENT_DRIVER,
          providerInstanceId: claudeAgentInstanceId,
          threadId: threadB,
          cwd: "/tmp/project-b",
          runtimeMode: "full-access",
        });

        // Switch chat A from Codex to Claude; Codex stopSession fails so the
        // stale Codex session remains live in the Codex adapter even after
        // A's persisted binding moves to Claude.
        yield* provider.startSession(threadA, {
          provider: CLAUDE_AGENT_DRIVER,
          providerInstanceId: claudeAgentInstanceId,
          threadId: threadA,
          cwd: "/tmp/project-a",
          runtimeMode: "full-access",
        });

        const sessions = yield* provider.listSessions();
        const sessionB = sessions.find((session) => session.threadId === threadB);
        assert.isDefined(sessionB);
        assert.equal(sessionB?.provider, CLAUDE_AGENT_DRIVER);

        const entriesA = sessions.filter((session) => session.threadId === threadA);
        assert.lengthOf(entriesA, 1);
        assert.equal(entriesA[0]?.provider, CLAUDE_AGENT_DRIVER);
        assert.equal(entriesA[0]?.providerInstanceId, claudeAgentInstanceId);

        // getSession must return the binding-owned Claude session rather than
        // breaking early on the stale Codex session that comes first in adapter order.
        const getA = yield* provider.getSession!(threadA);
        assert.equal(Option.isSome(getA), true);
        if (Option.isSome(getA)) {
          assert.equal(getA.value.provider, CLAUDE_AGENT_DRIVER);
          assert.equal(getA.value.providerInstanceId, claudeAgentInstanceId);
        }

        // Stopping the new Claude session leaves only the failed-to-stop stale
        // Codex session behind; it must never be reported as chat A's owner.
        yield* provider.stopSession({ threadId: threadA });
        const afterStopSessions = yield* provider.listSessions();
        assert.isUndefined(afterStopSessions.find((session) => session.threadId === threadA));
        assert.isDefined(afterStopSessions.find((session) => session.threadId === threadB));
        assert.equal(Option.isNone(yield* provider.getSession!(threadA)), true);

        // Daemon draining and account-login checks still see the leftover live
        // Codex session without giving it Claude's resume cursor.
        const leftoverAllLive = yield* provider.listAllLiveSessions!();
        const leftoverCodexA = leftoverAllLive.find(
          (session) =>
            session.threadId === threadA && session.providerInstanceId === codexInstanceId,
        );
        assert.isDefined(leftoverCodexA);
        assert.equal(leftoverCodexA?.provider, CODEX_DRIVER);
        assert.notDeepEqual(leftoverCodexA?.resumeCursor, { resume: CLAUDE_HISTORY_ROOT });
      }).pipe(Effect.provide(providerLayer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

const decodeClaudeSettings = ProviderJsonSchema.decodeSync(ClaudeSettings);

type FakeClaudeRuntime = ReturnType<NonNullable<ClaudeAdapterLiveOptions["createQuery"]>>;

function makeFakeCloseableClaudeQuery(): FakeClaudeRuntime & {
  closeCalls: number;
  closeFailure: Error | undefined;
} {
  let done = false;
  let resolveNext: ((result: IteratorResult<never, void>) => void) | undefined;
  const finish = () => {
    done = true;
    const waiter = resolveNext;
    resolveNext = undefined;
    waiter?.({ done: true, value: undefined });
  };
  const query: FakeClaudeRuntime & {
    closeCalls: number;
    closeFailure: Error | undefined;
  } = {
    closeCalls: 0,
    closeFailure: undefined,
    interrupt: async () => undefined,
    setModel: async () => undefined,
    applyFlagSettings: async () => undefined,
    setPermissionMode: async () => undefined,
    setMaxThinkingTokens: async () => undefined,
    close: () => {
      query.closeCalls += 1;
      if (query.closeFailure) {
        throw query.closeFailure;
      }
      finish();
    },
    [Symbol.asyncIterator]() {
      return {
        next: () => {
          if (done) return Promise.resolve({ done: true, value: undefined });
          return new Promise<IteratorResult<never, void>>((resolve) => {
            resolveNext = resolve;
          });
        },
        return: () => {
          finish();
          return Promise.resolve({ done: true, value: undefined });
        },
      };
    },
  };
  return query;
}

function makeRealClaudeProviderServiceLayer(instanceIds: ReadonlyArray<ProviderInstanceId>) {
  const queriesByInstance = new Map<
    ProviderInstanceId,
    Array<ReturnType<typeof makeFakeCloseableClaudeQuery>>
  >();
  for (const instanceId of instanceIds) {
    queriesByInstance.set(instanceId, []);
  }
  const claudeSettings = decodeClaudeSettings({});
  const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
    Layer.provide(SqlitePersistenceTest),
  );
  const directoryLayer = ProviderSessionDirectoryLive.pipe(Layer.provide(runtimeRepositoryLayer));
  const serverConfigLayer = ServerConfig.layerTest("/tmp/provider-service-claude-fenced", {
    prefix: "cafe-provider-service-claude-fenced-",
  });
  const registryLayer = Layer.effect(
    ProviderAdapterRegistry,
    Effect.gen(function* () {
      const adapters: Record<string, ProviderAdapterShape<ProviderAdapterError>> = {};
      for (const instanceId of instanceIds) {
        adapters[instanceId] = yield* makeClaudeAdapter(claudeSettings, {
          instanceId,
          environment: {},
          createQuery: () => {
            const query = makeFakeCloseableClaudeQuery();
            queriesByInstance.get(instanceId)!.push(query);
            return query;
          },
        });
      }
      return makeAdapterRegistryMock(adapters);
    }),
  ).pipe(
    Layer.provide(serverConfigLayer),
    Layer.provide(defaultServerSettingsLayer),
    Layer.provide(NodeServices.layer),
  );
  const layer = makeProviderServiceLive().pipe(
    Layer.provide(registryLayer),
    Layer.provideMerge(directoryLayer),
    Layer.provide(defaultServerSettingsLayer),
    Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
  );
  return { layer, queriesByInstance };
}

it.effect(
  "retries closing a fenced Claude session on Stop, publishes one session.exited, and allows restart",
  () =>
    Effect.gen(function* () {
      const { layer, queriesByInstance } = makeRealClaudeProviderServiceLayer([
        claudeAgentInstanceId,
      ]);
      yield* Effect.gen(function* () {
        const provider = yield* ProviderService;
        const threadId = asThreadId("thread-claude-fenced-stop-retry");
        const events: ProviderRuntimeEvent[] = [];
        const eventsFiber = yield* Stream.runForEach(provider.streamEvents, (event) =>
          Effect.sync(() => {
            events.push(event);
          }),
        ).pipe(Effect.forkChild);
        yield* advanceTestClock(50);

        yield* provider.startSession(threadId, {
          provider: CLAUDE_AGENT_DRIVER,
          providerInstanceId: claudeAgentInstanceId,
          threadId,
          runtimeMode: "full-access",
        });
        const queries = queriesByInstance.get(claudeAgentInstanceId)!;
        assert.lengthOf(queries, 1);
        const firstQuery = queries[0]!;

        // First Stop fails to close the native query and leaves the session fenced.
        firstQuery.closeFailure = new Error("synthetic close failure");
        yield* provider.stopSession({ threadId });
        assert.equal(firstQuery.closeCalls, 1);

        // Starting a new session retries the close and is refused while it fails.
        const blockedFirst = yield* provider
          .startSession(threadId, {
            provider: CLAUDE_AGENT_DRIVER,
            providerInstanceId: claudeAgentInstanceId,
            threadId,
            runtimeMode: "full-access",
          })
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(blockedFirst));
        assert.equal(firstQuery.closeCalls, 2);
        assert.lengthOf(queries, 1);

        // Second Stop while close still fails retries close and keeps the fence.
        yield* provider.stopSession({ threadId });
        assert.equal(firstQuery.closeCalls, 3);
        const blockedSecond = yield* provider
          .startSession(threadId, {
            provider: CLAUDE_AGENT_DRIVER,
            providerInstanceId: claudeAgentInstanceId,
            threadId,
            runtimeMode: "full-access",
          })
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(blockedSecond));
        assert.equal(firstQuery.closeCalls, 4);
        assert.lengthOf(queries, 1);

        // Once close can succeed, Stop retires the fenced session and emits one exit.
        firstQuery.closeFailure = undefined;
        yield* provider.stopSession({ threadId });
        assert.equal(firstQuery.closeCalls, 5);
        yield* advanceTestClock(50);
        assert.equal(
          events.filter((event) => event.threadId === threadId && event.type === "session.exited")
            .length,
          1,
        );

        // Starting a new session now succeeds normally.
        yield* provider.startSession(threadId, {
          provider: CLAUDE_AGENT_DRIVER,
          providerInstanceId: claudeAgentInstanceId,
          threadId,
          runtimeMode: "full-access",
        });
        assert.lengthOf(queries, 2);

        yield* provider.stopSession({ threadId });
        yield* Fiber.interrupt(eventsFiber);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "retries closing a fenced Claude session on permanent delete and refuses completion until closed",
  () =>
    Effect.gen(function* () {
      const { layer, queriesByInstance } = makeRealClaudeProviderServiceLayer([
        claudeAgentInstanceId,
      ]);
      yield* Effect.gen(function* () {
        const provider = yield* ProviderService;
        const threadId = asThreadId("thread-claude-fenced-hard-delete");

        yield* provider.startSession(threadId, {
          provider: CLAUDE_AGENT_DRIVER,
          providerInstanceId: claudeAgentInstanceId,
          threadId,
          runtimeMode: "full-access",
        });
        const firstQuery = queriesByInstance.get(claudeAgentInstanceId)![0]!;
        firstQuery.closeFailure = new Error("synthetic close failure");
        yield* provider.stopSession({ threadId });
        assert.equal(firstQuery.closeCalls, 1);

        // Permanent delete retries the close and must fail if closure is still uncertain.
        const failedDelete = yield* provider
          .quiesceThreadForHardDelete({ threadId })
          .pipe(Effect.exit);
        assert.equal(firstQuery.closeCalls, 2);
        assert.isTrue(Exit.isFailure(failedDelete));

        // Once close succeeds, permanent delete retries and completes cleanly.
        firstQuery.closeFailure = undefined;
        yield* provider.quiesceThreadForHardDelete({ threadId });
        assert.equal(firstQuery.closeCalls, 3);
        assert.deepEqual(yield* provider.listSessions(), []);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "retries closing a fenced Claude session on account switch and blocks a competing query until retired",
  () =>
    Effect.gen(function* () {
      const claudeAccountB = ProviderInstanceId.make("claude-account-b");
      const { layer, queriesByInstance } = makeRealClaudeProviderServiceLayer([
        claudeAgentInstanceId,
        claudeAccountB,
      ]);
      yield* Effect.gen(function* () {
        const provider = yield* ProviderService;
        const threadId = asThreadId("thread-claude-fenced-account-switch");

        yield* provider.startSession(threadId, {
          provider: CLAUDE_AGENT_DRIVER,
          providerInstanceId: claudeAgentInstanceId,
          threadId,
          runtimeMode: "full-access",
        });
        const accountAQuery = queriesByInstance.get(claudeAgentInstanceId)![0]!;
        const accountBQueries = queriesByInstance.get(claudeAccountB)!;

        accountAQuery.closeFailure = new Error("synthetic close failure");
        yield* provider.stopSession({ threadId });
        assert.equal(accountAQuery.closeCalls, 1);

        // Switching to another account retries account A and must not start B while fenced.
        const blockedSwitch = yield* provider
          .startSession(threadId, {
            provider: CLAUDE_AGENT_DRIVER,
            providerInstanceId: claudeAccountB,
            threadId,
            runtimeMode: "full-access",
          })
          .pipe(Effect.exit);
        assert.equal(accountAQuery.closeCalls, 2);
        assert.isTrue(Exit.isFailure(blockedSwitch));
        assert.lengthOf(accountBQueries, 0);

        // Once account A can close, switching retires A and starts B cleanly.
        accountAQuery.closeFailure = undefined;
        yield* provider.startSession(threadId, {
          provider: CLAUDE_AGENT_DRIVER,
          providerInstanceId: claudeAccountB,
          threadId,
          runtimeMode: "full-access",
        });
        assert.equal(accountAQuery.closeCalls, 3);
        assert.lengthOf(accountBQueries, 1);

        yield* provider.stopSession({ threadId });
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
);
