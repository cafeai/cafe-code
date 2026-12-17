// @effect-diagnostics nodeBuiltinImport:off
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setImmediate as waitForEventLoopTurn } from "node:timers/promises";

import {
  type OrchestrationCommand,
  OrchestrationReadModel,
  ProviderDriverKind,
  ProviderRuntimeEvent,
  ProviderSession,
  ProviderInstanceId,
  RuntimeItemId,
  RuntimeTaskId,
  SubagentRuntimeId,
} from "@cafecode/contracts";
import {
  ApprovalRequestId,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EventId,
  MessageId,
  ProjectId,
  ProviderItemId,
  type ServerSettings,
  ThreadId,
  TurnId,
} from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import {
  UsageStatsService,
  type UsageStatsServiceShape,
} from "../../usageStats/Services/UsageStatsService.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeCodexCompactionDiagnosticsTracker } from "@cafecode/shared/codexCompactionDiagnostics";
import { GEMINI_STEER_SUBMISSION_ACTIVITY_KIND } from "@cafecode/shared/providerWorkLog";

import { OrchestrationEventStoreLive } from "../../persistence/Layers/OrchestrationEventStore.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../../persistence/Layers/OrchestrationCommandReceipts.ts";
import { SqlitePersistenceTest } from "../../persistence/Sqlite.test.fixture.ts";
import { makeSqlitePersistenceLive } from "../../persistence/Layers/Sqlite.ts";
import {
  ProviderService,
  type ProviderServiceShape,
} from "../../provider/Services/ProviderService.ts";
import { RepositoryIdentityResolver } from "../../project/Services/RepositoryIdentityResolver.ts";
import { OrchestrationEngineLive } from "./OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "./ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./ProjectionSnapshotQuery.ts";
import { ProviderRuntimeIngestionLive } from "./ProviderRuntimeIngestion.ts";
import { RuntimeReceiptBusLive } from "./RuntimeReceiptBus.ts";
import {
  OrchestrationEngineService,
  type OrchestrationEngineShape,
} from "../Services/OrchestrationEngine.ts";
import { ProviderRuntimeIngestionService } from "../Services/ProviderRuntimeIngestion.ts";
import { classifyCodexTransientFailure } from "../../provider/codexTransientFailure.ts";
import { makeProviderDiagnostic } from "@cafecode/shared/providerDiagnostic";
import { makeProviderActivityDiagnosticStore } from "../../persistence/Layers/ProviderActivityDiagnostics.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import { RuntimeReceiptBus } from "../Services/RuntimeReceiptBus.ts";
import { ServerConfig } from "../../config.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import {
  PROVIDER_DAEMON_RUNTIME_CURSOR_PROJECTOR,
  attachProviderDaemonRuntimeEventCursor,
  providerDaemonCursorProjector,
} from "../../providerDaemon/ProviderDaemonRuntimeCursor.ts";
import {
  buildCodexSteerAcceptedActivityCommand,
  CODEX_TERMINAL_STEER_RECOVERY,
} from "../codexSteerRecovery.ts";
import { buildCodexSteerClientCorrelationId } from "../../provider/codexSteerCorrelation.ts";
import { PROVIDER_RUNTIME_OWNERSHIP_LOST_REASON } from "../../provider/providerRuntimeOwnerEvidence.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { PROVIDER_PIPELINE_POLICY } from "@cafecode/shared/providerPipelinePolicy";
import {
  codexTransientAcceptanceCommandId,
  makeCodexTransientRecoveryChainReader,
} from "../providerRuntimeRecovery.ts";

function makeTestServerSettingsLayer(overrides: Partial<ServerSettings> = {}) {
  return ServerSettingsService.layerTest(overrides);
}

const RepositoryIdentityResolverTest = Layer.succeed(RepositoryIdentityResolver, {
  resolve: (cwd: string) =>
    Effect.succeed({
      canonicalKey: "github.com/cafecode/runtime-ingestion-test",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://github.com/cafecode/runtime-ingestion-test.git",
      },
      rootPath: cwd,
      displayName: "cafecode/runtime-ingestion-test",
      provider: "github" as const,
      owner: "cafecode",
      name: "runtime-ingestion-test",
    }),
});

const asProjectId = (value: string): ProjectId => ProjectId.make(value);
const asItemId = (value: string): ProviderItemId => ProviderItemId.make(value);
const asEventId = (value: string): EventId => EventId.make(value);
const asMessageId = (value: string): MessageId => MessageId.make(value);
const asThreadId = (value: string): ThreadId => ThreadId.make(value);
const asTurnId = (value: string): TurnId => TurnId.make(value);
const providerRuntimeEventJson = Schema.fromJsonString(ProviderRuntimeEvent);
const encodeProviderRuntimeEventJson = Schema.encodeSync(providerRuntimeEventJson);
const decodeProviderRuntimeEventJson = Schema.decodeUnknownSync(providerRuntimeEventJson);

function codexAsyncQuestionCompletion(
  itemId: string,
  questions: unknown,
): Extract<ProviderRuntimeEvent, { readonly type: "item.completed" }> {
  const data = {
    threadId: "provider-root-thread",
    turnId: "turn-async-questions",
    item: {
      id: itemId,
      type: "agentMessage",
      delivery: "async",
      phase: "final_answer",
      text: "Which approach should I use? Work continues while you decide.",
      questions,
      ignoredPrivateField: "private-question-extra-sentinel",
    },
  };
  return {
    type: "item.completed",
    eventId: asEventId(`evt-async-questions-${itemId}`),
    provider: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    createdAt: "2026-01-01T00:00:00.000Z",
    threadId: asThreadId("thread-1"),
    turnId: asTurnId(data.turnId),
    itemId: RuntimeItemId.make(itemId),
    providerRefs: { providerTurnId: data.turnId, providerItemId: asItemId(itemId) },
    raw: { source: "codex.app-server.notification", method: "item/completed", payload: data },
    payload: {
      itemType: "assistant_message",
      status: "completed",
      detail: data.item.text,
      data,
    },
  };
}

type LegacyProviderRuntimeEvent = {
  readonly type: string;
  readonly eventId: EventId;
  readonly provider: ProviderRuntimeEvent["provider"];
  readonly createdAt: string;
  readonly threadId: ThreadId;
  readonly turnId?: string | undefined;
  readonly itemId?: string | undefined;
  readonly requestId?: string | undefined;
  readonly payload?: unknown | undefined;
  readonly [key: string]: unknown;
};

type LegacyTurnCompletedEvent = LegacyProviderRuntimeEvent & {
  readonly type: "turn.completed";
  readonly payload?: undefined;
  readonly status: "completed" | "failed" | "interrupted" | "cancelled";
  readonly errorMessage?: string | undefined;
};

function isLegacyTurnCompletedEvent(
  event: LegacyProviderRuntimeEvent,
): event is LegacyTurnCompletedEvent {
  return (
    event.type === "turn.completed" &&
    event.payload === undefined &&
    typeof event.status === "string"
  );
}

function withDaemonCursor(event: LegacyProviderRuntimeEvent, cursor: number): ProviderRuntimeEvent {
  return attachProviderDaemonRuntimeEventCursor(event as ProviderRuntimeEvent, cursor);
}

const unsupportedProviderCall = () =>
  Effect.die(new Error("Unsupported provider call in test")) as never;

function createProviderServiceHarness() {
  const runtimeEventPubSub = Effect.runSync(PubSub.unbounded<ProviderRuntimeEvent>());
  const runtimeSessions: ProviderSession[] = [];

  const service: ProviderServiceShape = {
    startSession: () => unsupportedProviderCall(),
    forkSession: () => unsupportedProviderCall(),
    discardSessionFork: () => unsupportedProviderCall(),
    sendTurn: () => unsupportedProviderCall(),
    steerTurn: () => unsupportedProviderCall(),
    interruptTurn: () => unsupportedProviderCall(),
    respondToRequest: () => unsupportedProviderCall(),
    respondToUserInput: () => unsupportedProviderCall(),
    snoozeUserInput: () => unsupportedProviderCall(),
    stopSession: () => unsupportedProviderCall(),
    quiesceThreadForHardDelete: () => unsupportedProviderCall(),
    restartProviderRuntime: () => unsupportedProviderCall(),
    listSessions: () => Effect.succeed([...runtimeSessions]),
    getCapabilities: () =>
      Effect.succeed({ sessionModelSwitch: "in-session", liveSteer: "unsupported" }),
    getInstanceInfo: (instanceId) => {
      const driverKind = ProviderDriverKind.make(String(instanceId));
      return Effect.succeed({
        instanceId,
        driverKind,
        displayName: undefined,
        enabled: true,
        continuationIdentity: {
          driverKind,
          continuationKey: `${driverKind}:instance:${instanceId}`,
        },
      });
    },
    rollbackConversation: () => unsupportedProviderCall(),
    readSubagentDetail: () => unsupportedProviderCall(),
    get streamEvents() {
      return Stream.fromPubSub(runtimeEventPubSub);
    },
  };

  const setSession = (session: ProviderSession): void => {
    const existingIndex = runtimeSessions.findIndex((entry) => entry.threadId === session.threadId);
    if (existingIndex >= 0) {
      runtimeSessions[existingIndex] = session;
      return;
    }
    runtimeSessions.push(session);
  };

  const clearSessions = (): void => {
    runtimeSessions.splice(0, runtimeSessions.length);
  };

  const normalizeLegacyEvent = (event: LegacyProviderRuntimeEvent): ProviderRuntimeEvent => {
    if (isLegacyTurnCompletedEvent(event)) {
      const normalized: Extract<ProviderRuntimeEvent, { type: "turn.completed" }> = {
        ...(event as Omit<Extract<ProviderRuntimeEvent, { type: "turn.completed" }>, "payload">),
        payload: {
          state: event.status,
          ...(typeof event.errorMessage === "string" ? { errorMessage: event.errorMessage } : {}),
        },
      };
      return normalized;
    }

    return event as ProviderRuntimeEvent;
  };

  const emit = (event: LegacyProviderRuntimeEvent): void => {
    Effect.runSync(PubSub.publish(runtimeEventPubSub, normalizeLegacyEvent(event)));
  };

  return {
    service,
    emit,
    setSession,
    clearSessions,
  };
}

type ProviderRuntimeTestReadModel = OrchestrationReadModel;
type ProviderRuntimeTestThread = ProviderRuntimeTestReadModel["threads"][number];
type ProviderRuntimeTestMessage = ProviderRuntimeTestThread["messages"][number];
type ProviderRuntimeTestProposedPlan = ProviderRuntimeTestThread["proposedPlans"][number];
type ProviderRuntimeTestActivity = ProviderRuntimeTestThread["activities"][number];
type ProviderRuntimeTestCheckpoint = ProviderRuntimeTestThread["checkpoints"][number];

const recoveryActivities = (thread: ProviderRuntimeTestThread) =>
  thread.activities.filter(
    (activity) =>
      activity.kind === "runtime.warning" &&
      (activity.payload as Readonly<Record<string, unknown>> | undefined)?.recovery ===
        "provider-runtime-ownership-lost",
  );

async function waitForThread(
  readModel: () => Promise<ProviderRuntimeTestReadModel>,
  predicate: (thread: ProviderRuntimeTestThread) => boolean,
  timeoutMs = 2000,
  threadId: ThreadId = asThreadId("thread-1"),
) {
  const deadline = performance.now() + timeoutMs;
  while (true) {
    const snapshot = await readModel();
    const thread = snapshot.threads.find((entry) => entry.id === threadId);
    if (thread && predicate(thread)) {
      return thread;
    }
    if (performance.now() >= deadline) {
      throw new Error("Timed out waiting for thread state");
    }
    // Projection work may cross a Node I/O boundary. Yield one macrotask without recursively
    // spinning Effect fibers, while retaining the timeout only as a failure guard.
    await waitForEventLoopTurn();
  }
}

describe("ProviderRuntimeIngestion", () => {
  let runtime: ManagedRuntime.ManagedRuntime<
    | OrchestrationEngineService
    | ProviderRuntimeIngestionService
    | ProjectionSnapshotQuery
    | RuntimeReceiptBus
    | SqlClient.SqlClient,
    unknown
  > | null = null;
  let scope: Scope.Closeable | null = null;
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  async function disposeCurrentHarness(): Promise<void> {
    if (scope) {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
    scope = null;
    if (runtime) {
      await runtime.dispose();
    }
    runtime = null;
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    await disposeCurrentHarness();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  async function createHarness(options?: {
    logMessages?: unknown[];
    recordAccounting?: UsageStatsServiceShape["recordAccounting"];
    serverSettings?: Partial<ServerSettings>;
    databasePath?: string;
    /**
     * Live provider-progress correlation must stay on the compact steer
     * ledgers. A broad acceptance-evidence projection read can synchronously
     * scan a mature thread's activity/event history and starve desktop
     * readiness, so focused tests can make that legacy path fatal.
     */
    failOnCodexSteerAcceptanceEvidenceRead?: boolean;
    dispatchGate?: (
      command: OrchestrationCommand,
      dispatch: OrchestrationEngineShape["dispatch"],
    ) => ReturnType<OrchestrationEngineShape["dispatch"]>;
    listSessionsGate?: (
      read: ReturnType<ProviderServiceShape["listSessions"]>,
    ) => ReturnType<ProviderServiceShape["listSessions"]>;
  }) {
    const workspaceRoot = makeTempDir("t3-provider-project-");
    fs.mkdirSync(path.join(workspaceRoot, ".git"));
    const provider = createProviderServiceHarness();
    const persistenceLayer =
      options?.databasePath === undefined
        ? SqlitePersistenceTest
        : makeSqlitePersistenceLive(options.databasePath);
    const orchestrationLayer = OrchestrationEngineLive.pipe(
      Layer.provide(OrchestrationProjectionSnapshotQueryLive),
      Layer.provide(OrchestrationProjectionPipelineLive),
      Layer.provide(OrchestrationEventStoreLive),
      Layer.provide(OrchestrationCommandReceiptRepositoryLive),
      Layer.provide(RepositoryIdentityResolverTest),
      Layer.provide(persistenceLayer),
    );
    const orchestrationEngineLayer = options?.dispatchGate
      ? Layer.effect(
          OrchestrationEngineService,
          Effect.gen(function* () {
            const engine = yield* OrchestrationEngineService;
            return {
              ...engine,
              dispatch: (command) => options.dispatchGate!(command, engine.dispatch),
            } satisfies OrchestrationEngineShape;
          }),
        ).pipe(Layer.provide(orchestrationLayer))
      : orchestrationLayer;
    const baseProjectionSnapshotLayer = OrchestrationProjectionSnapshotQueryLive.pipe(
      Layer.provide(RepositoryIdentityResolverTest),
      Layer.provide(persistenceLayer),
    );
    const projectionSnapshotLayer = options?.failOnCodexSteerAcceptanceEvidenceRead
      ? Layer.effect(
          ProjectionSnapshotQuery,
          Effect.gen(function* () {
            const query = yield* ProjectionSnapshotQuery;
            return {
              ...query,
              getCodexSteerAcceptanceEvidence: (input) =>
                input?.exactAcceptedBarrier !== undefined
                  ? query.getCodexSteerAcceptanceEvidence(input)
                  : Effect.die(
                      "Live provider ingestion must not read broad Codex acceptance evidence",
                    ),
            };
          }),
        ).pipe(Layer.provide(baseProjectionSnapshotLayer))
      : baseProjectionSnapshotLayer;
    const layer = ProviderRuntimeIngestionLive.pipe(
      Layer.provideMerge(orchestrationEngineLayer),
      Layer.provideMerge(projectionSnapshotLayer),
      Layer.provideMerge(persistenceLayer),
      Layer.provideMerge(RuntimeReceiptBusLive),
      Layer.provideMerge(
        Layer.succeed(ProviderService, {
          ...provider.service,
          listSessions: () =>
            options?.listSessionsGate
              ? options.listSessionsGate(provider.service.listSessions())
              : provider.service.listSessions(),
        }),
      ),
      // These projection tests intentionally substitute only the required
      // settlement boundary; ledger correctness has its own real-SQL suite.
      Layer.provideMerge(
        Layer.succeed(UsageStatsService, {
          recordAccounting: options?.recordAccounting ?? (() => Effect.void),
          get: Effect.die("unused usage get in ingestion harness"),
          snapshot: Effect.die("unused usage snapshot in ingestion harness"),
          flush: Effect.void,
        }),
      ),
      Layer.provideMerge(makeTestServerSettingsLayer(options?.serverSettings)),
      // Runtime disposal already joins this layer's finalizers. Keep its
      // derived data directories temporary without changing the workspace cwd.
      Layer.provideMerge(
        ServerConfig.layerTest(process.cwd(), { prefix: "cafe-provider-ingestion-" }),
      ),
      Layer.provideMerge(NodeServices.layer),
    );
    runtime = ManagedRuntime.make(
      options?.logMessages
        ? layer.pipe(
            Layer.provide(
              Logger.layer([Logger.make(({ message }) => options.logMessages!.push(message))], {
                mergeWithExisting: false,
              }),
            ),
          )
        : layer,
    );
    const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
    const snapshotQuery = await runtime.runPromise(Effect.service(ProjectionSnapshotQuery));
    const ingestion = await runtime.runPromise(Effect.service(ProviderRuntimeIngestionService));
    const receiptBus = await runtime.runPromise(Effect.service(RuntimeReceiptBus));
    const sql = await runtime.runPromise(Effect.service(SqlClient.SqlClient));
    scope = await Effect.runPromise(Scope.make("sequential"));
    await Effect.runPromise(ingestion.start().pipe(Scope.provide(scope)));
    const drain = () => Effect.runPromise(ingestion.drain);

    const createdAt = "2026-01-01T00:00:00.000Z";
    await Effect.runPromise(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-provider-project-create"),
        projectId: asProjectId("project-1"),
        title: "Provider Project",
        workspaceRoot,
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await Effect.runPromise(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-create"),
        threadId: ThreadId.make("thread-1"),
        projectId: asProjectId("project-1"),
        title: "Thread",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );
    await Effect.runPromise(
      engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-seed"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          updatedAt: createdAt,
          lastError: null,
        },
        createdAt,
      }),
    );
    provider.setSession({
      provider: ProviderDriverKind.make("codex"),
      status: "ready",
      runtimeMode: "approval-required",
      threadId: ThreadId.make("thread-1"),
      createdAt,
      updatedAt: createdAt,
    });

    return {
      engine,
      readModel: () => Effect.runPromise(snapshotQuery.getSnapshot()),
      readThreadShell: (threadId: ThreadId) =>
        Effect.runPromise(
          snapshotQuery.getThreadShellById(threadId).pipe(Effect.map(Option.getOrNull)),
        ),
      emit: provider.emit,
      setProviderSession: provider.setSession,
      clearProviderSessions: provider.clearSessions,
      receiptBus,
      sql,
      drain,
      readTurnStartBinding: (threadId: ThreadId, turnId: TurnId | null) =>
        Effect.runPromise(
          sql<{
            readonly messageId: string | null;
            readonly sourceProposedPlanThreadId: string | null;
            readonly sourceProposedPlanId: string | null;
            readonly requestedAt: string | null;
          }>`
            SELECT
              pending_message_id AS "messageId",
              source_proposed_plan_thread_id AS "sourceProposedPlanThreadId",
              source_proposed_plan_id AS "sourceProposedPlanId",
              requested_at AS "requestedAt"
            FROM projection_turns
            WHERE thread_id = ${threadId} AND turn_id IS ${turnId}
            LIMIT 1
          `,
        ).then((rows) => rows[0] ?? null),
      setDurableProviderDaemonCursor: (cursor: number) =>
        Effect.runPromise(
          sql`
            INSERT INTO projection_state (projector, last_applied_sequence, updated_at)
            VALUES (
              ${PROVIDER_DAEMON_RUNTIME_CURSOR_PROJECTOR},
              ${cursor},
              ${"2026-01-01T00:00:00.000Z"}
            )
            ON CONFLICT (projector)
            DO UPDATE SET
              last_applied_sequence = excluded.last_applied_sequence,
              updated_at = excluded.updated_at
          `,
        ),
      readDurableProviderDaemonCursor: () =>
        Effect.runPromise(
          sql<{ readonly lastAppliedSequence: number }>`
            SELECT last_applied_sequence AS "lastAppliedSequence"
            FROM projection_state
            WHERE projector = ${PROVIDER_DAEMON_RUNTIME_CURSOR_PROJECTOR}
          `,
        ).then((rows) => rows[0]?.lastAppliedSequence ?? null),
      readPendingAcceptedSteerCount: (threadId: ThreadId) =>
        Effect.runPromise(
          sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count
            FROM orchestration_pending_codex_steer_acceptances
            WHERE thread_id = ${threadId}
          `,
        ).then((rows) => rows[0]?.count ?? 0),
      readUnsettledSteerIntentCount: (threadId: ThreadId) =>
        Effect.runPromise(
          sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count
            FROM orchestration_unsettled_codex_steer_intents
            WHERE thread_id = ${threadId}
          `,
        ).then((rows) => rows[0]?.count ?? 0),
      retireThreadForHardDelete: ingestion.retireThreadForHardDelete,
    };
  }

  it("records native review lifecycle without duplicating findings or finishing a still-active turn", async () => {
    const harness = await createHarness();
    const threadId = asThreadId("thread-1");
    const turnId = asTurnId("review-native-turn");
    const base = {
      threadId,
      turnId,
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:01.000Z",
    };
    harness.emit({ ...base, type: "turn.started", eventId: asEventId("review-turn-start") });
    harness.emit({
      ...base,
      type: "item.started",
      eventId: asEventId("review-entered"),
      itemId: asItemId("review-enter-item"),
      payload: {
        itemType: "review_entered",
        title: "Native review",
        detail: "Inspect concurrency",
      },
    });
    harness.emit({
      ...base,
      type: "item.completed",
      eventId: asEventId("review-exited"),
      itemId: asItemId("review-exit-item"),
      payload: {
        itemType: "review_exited",
        title: "Native review findings",
        detail: "No findings.",
      },
    });
    await harness.drain();
    const reviewing = await waitForThread(harness.readModel, (thread) =>
      thread.activities.some((activity) => activity.kind === "review.exited"),
    );
    expect(
      reviewing.activities
        .filter((activity) => activity.kind.startsWith("review."))
        .map((activity) => activity.kind),
    ).toEqual(["review.started", "review.exited"]);
    expect(reviewing.latestTurn?.state).toBe("running");
    expect(reviewing.messages.filter((message) => message.role === "assistant")).toHaveLength(0);

    // Native Codex emits findings as an ordinary assistant item after the exit
    // marker. That is the single transcript source, even on replay.
    const assistant = {
      ...base,
      type: "item.completed" as const,
      eventId: asEventId("review-findings"),
      itemId: asItemId("review-assistant-item"),
      payload: {
        itemType: "assistant_message" as const,
        title: "Assistant message",
        detail: "No findings.",
      },
    };
    harness.emit(assistant);
    harness.emit(assistant);
    harness.emit({
      ...base,
      type: "turn.completed",
      eventId: asEventId("review-turn-complete"),
      payload: { state: "completed" },
    });
    await harness.drain();
    const done = await waitForThread(
      harness.readModel,
      (thread) => thread.latestTurn?.state === "completed",
    );
    expect(
      done.messages
        .filter((message) => message.role === "assistant")
        .map((message) => message.text),
    ).toEqual(["No findings."]);
  });

  it.each([
    ["manual", "already-pending"],
    ["automatic", "already-pending"],
    ["manual", "pending-during-proof"],
    ["automatic", "pending-during-proof"],
    ["manual", "pending-during-dispatch"],
    ["automatic", "pending-during-dispatch"],
  ] as const)(
    "retains newer %s pending input through a late Codex system error: %s",
    async (kind, scenario) => {
      const reached = Effect.runSync(Deferred.make<void>());
      const release = Effect.runSync(Deferred.make<void>());
      let gateInventory = false;
      const harness = await createHarness({
        dispatchGate: (command, dispatch) =>
          scenario === "pending-during-dispatch" &&
          command.type === "thread.session.set" &&
          String(command.commandId).includes(
            ":late-system-error-after-newer-input:thread-session-set",
          )
            ? Deferred.succeed(reached, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(dispatch(command)),
              )
            : dispatch(command),
        listSessionsGate: (read) =>
          gateInventory
            ? Deferred.succeed(reached, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(read),
              )
            : read,
      });
      const threadId = asThreadId("thread-1");
      const turnId = asTurnId("late-system-error-failed-root");
      const messageId = asMessageId("late-system-error-newer-input");
      const failedAt = "2026-01-01T00:00:02.000Z";
      const requestedAt = "2026-01-01T00:00:03.000Z";
      const identity = {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        subagentRuntimeId: SubagentRuntimeId.make("00000000-0000-4000-8000-000000000063"),
        threadId,
      };
      const nativeSession: ProviderSession = {
        ...identity,
        status: "ready",
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:01.000Z",
        updatedAt: failedAt,
        codexRootTurnFailure: {
          turnId,
          providerThreadId: "private-late-system-error-native-conversation",
          observedAt: failedAt,
          category: "server",
        },
      };
      harness.setProviderSession(nativeSession);
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("late-system-error-original-human-input"),
          threadId,
          message: {
            messageId: asMessageId("late-system-error-original-message"),
            role: "user",
            text: "Do the original work",
            attachments: [],
          },
          runtimeMode: "approval-required",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          createdAt: "2026-01-01T00:00:01.000Z",
        }),
      );
      harness.emit({
        ...identity,
        type: "turn.started",
        eventId: asEventId("late-system-error-root-start"),
        turnId,
        createdAt: "2026-01-01T00:00:01.000Z",
      });
      await harness.drain();
      harness.emit({
        ...identity,
        type: "turn.completed",
        eventId: asEventId("late-system-error-root-completed"),
        turnId,
        createdAt: failedAt,
        payload: {
          state: "failed",
          errorMessage: "The earlier root failed",
          nativeContextAvailable: true,
          codexTransientFailure: "server",
        },
      });
      await harness.drain();
      const readyThread = (await harness.readModel()).threads[0]!;
      expect(readyThread.session).toMatchObject({
        status: "ready",
        activeTurnId: null,
        lastError: "The earlier root failed",
        updatedAt: failedAt,
      });
      const failureEvent = (
        await Effect.runPromise(Stream.runCollect(harness.engine.readEvents(0)))
      ).find(
        (event) =>
          event.type === "thread.activity-appended" &&
          (event.payload.activity.payload as { recovery?: unknown } | undefined)?.recovery ===
            "codex-transient-root-failed",
      )!;
      expect(failureEvent).toBeDefined();
      let pendingSession: ProviderRuntimeTestThread["session"] = null;
      const admitNewInput = async () => {
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.turn.start",
            commandId: CommandId.make(
              kind === "automatic"
                ? "server:late-system-error-newer-input-start"
                : "late-system-error-newer-input-start",
            ),
            threadId,
            message: {
              messageId,
              role: "user",
              text: "This newly submitted input must remain pending",
              attachments: [],
            },
            runtimeMode: readyThread.runtimeMode,
            interactionMode: readyThread.interactionMode,
            ...(kind === "automatic"
              ? {
                  modelSelection: readyThread.modelSelection,
                  subagentLimits: readyThread.subagentLimits ?? {},
                  runtimeRecovery: {
                    sourceEventSequence: failureEvent.sequence,
                    turnId,
                    sessionUpdatedAt: failedAt,
                    codexTransientFailure: {
                      providerInstanceId: identity.providerInstanceId,
                      subagentRuntimeId: identity.subagentRuntimeId,
                      chainSourceEventSequence: failureEvent.sequence,
                      retryAttempt: 0,
                    },
                  },
                }
              : {}),
            createdAt: requestedAt,
          }),
        );
        pendingSession = (await harness.readModel()).threads[0]!.session;
        expect(pendingSession).toMatchObject({ status: kind === "manual" ? "starting" : "ready" });
      };
      if (scenario === "already-pending") {
        await admitNewInput();
      } else if (scenario === "pending-during-proof") {
        gateInventory = true;
      } else {
        // The diagnostic has no current failed-root proof. It therefore reads
        // no pending input and prepares an ordinary conservative error write.
        // Only the serialized engine can fence input admitted after that read.
        const { codexRootTurnFailure: _proof, ...withoutProof } = nativeSession;
        harness.setProviderSession(withoutProof);
      }
      harness.emit({
        ...identity,
        type: "thread.state.changed",
        eventId: asEventId("late-system-error-after-newer-input"),
        createdAt: "2026-01-01T00:00:04.000Z",
        raw: {
          source: "codex.app-server.notification",
          method: "thread/status/changed",
          payload: { status: { type: "systemError" } },
        },
        payload: { state: "error" },
      });
      if (scenario !== "already-pending") {
        await Effect.runPromise(Deferred.await(reached));
        try {
          // An automatic start retains ready/null and the failure clock, so
          // the usual captured session-tuple CAS cannot detect this new input.
          // Admission can win during either the proof read or queued dispatch;
          // neither boundary permits the old watch to consume that input.
          await admitNewInput();
        } finally {
          await Effect.runPromise(Deferred.succeed(release, undefined));
        }
      }
      await harness.drain();
      const afterDiagnostic = (await harness.readModel()).threads[0]!;
      expect(await harness.readTurnStartBinding(threadId, null)).toMatchObject({
        messageId,
        requestedAt,
      });
      expect(afterDiagnostic.messages.find((message) => message.id === messageId)).toMatchObject({
        role: "user",
        text: "This newly submitted input must remain pending",
      });
      expect(afterDiagnostic.session).toEqual(pendingSession);
      expect(
        await Effect.runPromise(harness.sql<{ state: string; completedAt: string }>`
          SELECT state, completed_at AS "completedAt" FROM projection_turns
          WHERE thread_id = ${threadId} AND turn_id = ${turnId}
        `),
      ).toEqual([{ state: "error", completedAt: failedAt }]);
      expect(
        afterDiagnostic.activities.filter(
          (activity) =>
            (activity.payload as { recovery?: unknown } | undefined)?.recovery ===
            "codex-transient-root-failed",
        ),
      ).toHaveLength(1);
    },
  );

  it.each([
    { phase: "prepared", restart: false },
    { phase: "finished", restart: false },
    { phase: "prepared", restart: true },
    { phase: "finished", restart: true },
  ] as const)(
    "rejects retired Claude content and terminal replay behind a $phase rewind fence (restart=$restart)",
    async ({ phase, restart }) => {
      const databasePath = path.join(makeTempDir("cafe-rewind-ingestion-"), "fixture.sqlite");
      const options = { databasePath, serverSettings: { enableAssistantStreaming: true } } as const;
      let harness = await createHarness(options);
      const threadId = asThreadId("thread-1");
      const turnId = asTurnId("rewind-native-turn");
      const provider = ProviderDriverKind.make("claudeAgent");
      const instanceId = ProviderInstanceId.make("claudeAgent");
      const runtimeId = "00000000-0000-4000-8000-000000000111";
      const createdAt = "2026-01-01T00:00:01.000Z";
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("rewind-claude-binding"),
          threadId,
          createdAt,
          session: {
            threadId,
            providerName: provider,
            providerInstanceId: instanceId,
            subagentRuntimeId: runtimeId,
            status: "ready",
            runtimeMode: "approval-required",
            activeTurnId: null,
            lastError: null,
            updatedAt: createdAt,
          },
        }),
      );
      harness.setProviderSession({
        threadId,
        provider,
        providerInstanceId: instanceId,
        subagentRuntimeId: runtimeId,
        status: "ready",
        runtimeMode: "approval-required",
        createdAt,
        updatedAt: createdAt,
      });
      const eventBase = {
        threadId,
        turnId,
        provider,
        providerInstanceId: instanceId,
        subagentRuntimeId: runtimeId,
        createdAt,
      };
      harness.emit({
        ...eventBase,
        type: "turn.started",
        eventId: asEventId("rewind-original-start"),
      });
      harness.emit({
        ...eventBase,
        type: "content.delta",
        eventId: asEventId("rewind-original-text"),
        itemId: asItemId("rewind-original-item"),
        payload: { streamKind: "assistant_text", delta: "Original conversation answer." },
      });
      const completed = {
        ...eventBase,
        type: "turn.completed",
        eventId: asEventId("rewind-original-completed"),
        payload: { state: "completed" },
      };
      harness.emit(completed);
      await harness.drain();
      await waitForThread(harness.readModel, (thread) =>
        thread.messages.some((message) => message.text === "Original conversation answer."),
      );
      // The real projection drops the old conversation, but the daemon may
      // still replay its complete event or previously unpublished suffixes.
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.revert.complete",
          commandId: CommandId.make("rewind-projection-finished"),
          threadId,
          turnCount: 0,
          createdAt,
        }),
      );
      await harness.drain();
      await Effect.runPromise(harness.sql`
        INSERT INTO provider_session_runtime
          (thread_id,provider_name,provider_instance_id,adapter_key,runtime_mode,status,last_seen_at,runtime_payload_json)
        VALUES (${threadId},'claudeAgent',${instanceId},'fixture','approval-required','stopped',${createdAt},
          ${JSON.stringify({ subagentRuntimeId: runtimeId })})
      `);
      await Effect.runPromise(harness.sql`
        INSERT INTO provider_conversation_rewinds
          (thread_id,operation_id,phase,provider_instance_id,runtime_id,expected_control_sequence,
            retained_turn_count,removed_turn_count,first_removed_turn_id,original_session_json,candidate_session_json)
        VALUES (${threadId},${crypto.randomUUID()},${phase},${instanceId},${runtimeId},0,0,1,${turnId},
          ${JSON.stringify({
            threadId,
            provider,
            providerInstanceId: instanceId,
            subagentRuntimeId: runtimeId,
            status: "ready",
            runtimeMode: "approval-required",
            createdAt,
            updatedAt: createdAt,
          })},NULL)
      `);
      if (restart) {
        // Close and reopen the isolated on-disk SQLite connection, dropping the
        // ingestion event cache. Rejection must come from the persisted fence.
        await disposeCurrentHarness();
        harness = await createHarness(options);
      }
      const before = (await harness.readModel()).threads[0]!;
      expect(before.messages).toHaveLength(0);
      await harness.setDurableProviderDaemonCursor(0);
      // An earlier completion receipt cannot grant old-generation authority.
      await Effect.runPromise(
        harness.receiptBus.publish({
          type: "provider.turn.ingestion-quiesced",
          threadId,
          turnId,
          provider,
          providerInstanceId: instanceId,
          sourceEventId: completed.eventId,
          createdAt,
        }),
      );
      harness.emit(withDaemonCursor(completed, 1_000));
      harness.emit({
        ...eventBase,
        type: "content.delta",
        eventId: asEventId("rewind-late-text"),
        itemId: asItemId("rewind-late-item"),
        payload: { streamKind: "assistant_text", delta: "Must not resurrect removed history." },
      });
      harness.emit(
        withDaemonCursor({ ...completed, eventId: asEventId("rewind-late-completed") }, 2_000),
      );
      await harness.drain();
      const after = (await harness.readModel()).threads[0]!;
      expect(after.messages).toEqual(before.messages);
      expect(after.checkpoints).toEqual(before.checkpoints);
      expect(after.latestTurn).toEqual(before.latestTurn);
      expect(after.session).toEqual(before.session);
      expect(await harness.readDurableProviderDaemonCursor()).toBe(2_000);
    },
  );

  it("preserves original preparation-time content when another chat advances the global cursor before refusal and restart", async () => {
    const databasePath = path.join(makeTempDir("cafe-preparing-replay-gap-"), "fixture.sqlite");
    const options = { databasePath, serverSettings: { enableAssistantStreaming: true } } as const;
    let harness = await createHarness(options);
    const threadId = asThreadId("thread-1");
    const otherThreadId = asThreadId("thread-2");
    const provider = ProviderDriverKind.make("claudeAgent");
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const runtimeId = "00000000-0000-4000-8000-000000000112";
    const createdAt = "2026-01-01T00:00:01.000Z";
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("prepare-gap-other-chat"),
        threadId: otherThreadId,
        projectId: asProjectId("project-1"),
        title: "Other chat",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );
    await Effect.runPromise(harness.sql`
      INSERT INTO provider_session_runtime
        (thread_id,provider_name,provider_instance_id,adapter_key,runtime_mode,status,last_seen_at,runtime_payload_json)
      VALUES (${threadId},'claudeAgent',${instanceId},'fixture','approval-required','ready',${createdAt},
        ${JSON.stringify({ subagentRuntimeId: runtimeId })})
    `);
    await Effect.runPromise(harness.sql`
      INSERT INTO provider_conversation_rewinds
        (thread_id,operation_id,phase,provider_instance_id,runtime_id,expected_control_sequence,
          retained_turn_count,removed_turn_count,first_removed_turn_id,original_session_json,candidate_session_json)
      VALUES (${threadId},${crypto.randomUUID()},'preparing',${instanceId},${runtimeId},0,0,1,'original-turn',
        ${JSON.stringify({
          threadId,
          provider,
          providerInstanceId: instanceId,
          subagentRuntimeId: runtimeId,
          status: "ready",
          runtimeMode: "approval-required",
          createdAt,
          updatedAt: createdAt,
        })},NULL)
    `);
    harness.emit(
      withDaemonCursor(
        {
          type: "content.delta",
          eventId: asEventId("original-during-preparation"),
          threadId,
          provider,
          providerInstanceId: instanceId,
          subagentRuntimeId: runtimeId,
          turnId: asTurnId("original-turn"),
          itemId: asItemId("original-preparation-item"),
          createdAt,
          payload: { streamKind: "assistant_text", delta: "Original source history must survive." },
        },
        1_000,
      ),
    );
    harness.emit(
      withDaemonCursor(
        {
          type: "content.delta",
          eventId: asEventId("other-chat-after-preparation"),
          threadId: otherThreadId,
          provider: ProviderDriverKind.make("codex"),
          turnId: asTurnId("other-turn"),
          itemId: asItemId("other-item"),
          createdAt,
          payload: {
            streamKind: "assistant_text",
            delta: "Other chat advanced the replay cursor.",
          },
        },
        2_000,
      ),
    );
    await harness.drain();
    expect(await harness.readDurableProviderDaemonCursor()).toBe(2_000);
    expect(
      (await harness.readModel()).threads.find((thread) => thread.id === threadId)?.messages,
    ).toContainEqual(expect.objectContaining({ text: "Original source history must survive." }));
    // The exact source query refused before native retirement. This is the
    // production transition, unlike prepared -> refused, which is forbidden.
    await Effect.runPromise(
      harness.sql`UPDATE provider_conversation_rewinds SET phase='refused' WHERE thread_id=${threadId} AND phase='preparing'`,
    );
    await disposeCurrentHarness();
    harness = await createHarness(options);
    expect(await harness.readDurableProviderDaemonCursor()).toBe(2_000);
    const reopened = (await harness.readModel()).threads.find((thread) => thread.id === threadId)!;
    expect(reopened.messages).toContainEqual(
      expect.objectContaining({ text: "Original source history must survive." }),
    );
    expect(
      reopened.messages.filter(
        (message) => message.text === "Original source history must survive.",
      ),
    ).toHaveLength(1);
  });

  it("retains exact runtime evidence across SQL snapshots, ordinary updates and explicit legacy replacement", async () => {
    const harness = await createHarness();
    const threadId = asThreadId("thread-1");
    const runtimeId = "00000000-0000-4000-8000-000000000001";
    const session = {
      threadId,
      status: "ready" as const,
      providerName: "codex",
      providerInstanceId: ProviderInstanceId.make("codex"),
      runtimeMode: "approval-required" as const,
      activeTurnId: null,
      lastError: null,
      updatedAt: "2026-01-01T00:00:01.000Z",
    };
    for (const [index, runtimeField] of [
      { subagentRuntimeId: runtimeId },
      {},
      { subagentRuntimeId: null },
    ].entries()) {
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make(`runtime-generation-${index}`),
          threadId,
          session: { ...session, ...runtimeField },
          createdAt: session.updatedAt,
        }),
      );
      const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId)!;
      expect(thread.session?.subagentRuntimeId ?? null).toBe(index === 2 ? null : runtimeId);
    }
  });

  it.each(["grok", "claudeAgent", "codex"] as const)(
    "settles %s completion after an explicit runtime clear is omitted by the SQL shell",
    async (providerName) => {
      const harness = await createHarness();
      const threadId = asThreadId("thread-1");
      const turnId = asTurnId("turn-with-cleared-runtime");
      const providerInstanceId = ProviderInstanceId.make(providerName);
      const startedAt = "2026-01-01T00:00:01.000Z";
      const completedAt = "2026-01-01T00:00:03.000Z";

      // Reproduce the real binding sequence, not just a comparison of hand-built
      // tuples: a native Codex generation exists, then bindSessionToThread clears
      // it for a session without generation evidence. The engine retains that
      // explicit null, while the SQL shell decoder omits its nullable column.
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("seed-previous-codex-runtime"),
          threadId,
          session: {
            threadId,
            status: "ready",
            providerName: "codex",
            providerInstanceId: ProviderInstanceId.make("codex"),
            subagentRuntimeId: "00000000-0000-4000-8000-000000000001",
            runtimeMode: "approval-required",
            activeTurnId: null,
            lastError: null,
            updatedAt: startedAt,
          },
          createdAt: startedAt,
        }),
      );
      for (const [index, runtimeField] of [{ subagentRuntimeId: null }, {}].entries()) {
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make(`cleared-runtime-binding-${index}`),
            threadId,
            session: {
              threadId,
              status: index === 0 ? "starting" : "running",
              providerName,
              providerInstanceId,
              ...runtimeField,
              runtimeMode: "approval-required",
              activeTurnId: index === 0 ? null : turnId,
              lastError: null,
              updatedAt: startedAt,
            },
            createdAt: startedAt,
          }),
        );
      }
      const runningShell = await harness.readThreadShell(threadId);
      expect(runningShell?.session).toMatchObject({ status: "running", activeTurnId: turnId });
      expect(runningShell?.session).not.toHaveProperty("subagentRuntimeId");
      const beforeCompletion = await Effect.runPromise(harness.engine.diagnosticsSnapshot);

      harness.emit({
        type: "turn.completed",
        eventId: asEventId("completion-with-cleared-runtime"),
        provider: ProviderDriverKind.make(providerName),
        providerInstanceId,
        threadId,
        turnId,
        createdAt: completedAt,
        payload: { state: "completed" },
      });
      await harness.drain();

      // The real engine must accept the SQL-derived observation, persist the
      // terminal transition, and expose it through both detail and shell reads.
      // A benign-looking swallowed CAS rejection used to leave these running.
      const completed = (await harness.readModel()).threads[0]!;
      expect(completed.session).toMatchObject({
        status: "ready",
        activeTurnId: null,
        updatedAt: completedAt,
      });
      expect(completed.latestTurn).toMatchObject({
        turnId,
        state: "completed",
        completedAt,
      });
      expect((await harness.readThreadShell(threadId))?.session).toMatchObject({
        status: "ready",
        activeTurnId: null,
      });
      const afterCompletion = await Effect.runPromise(harness.engine.diagnosticsSnapshot);
      expect(afterCompletion.rejectedCommandCount).toBe(beforeCompletion.rejectedCommandCount);
    },
  );

  it("ready availability replay cannot clear a concurrently admitted recovery intent", async () => {
    const reached = Effect.runSync(Deferred.make<void>());
    const release = Effect.runSync(Deferred.make<void>());
    let gateInventory = false;
    const harness = await createHarness({
      listSessionsGate: (read) =>
        gateInventory
          ? Deferred.succeed(reached, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.andThen(read),
            )
          : read,
    });
    const threadId = asThreadId("thread-1");
    const turnId = asTurnId("failed-root-ready-replay");
    const instanceId = ProviderInstanceId.make("codex");
    const runtimeId = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000061");
    const failedAt = "2026-01-01T00:00:02.000Z";
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("explicit-user-recovery-consent"),
        threadId,
        message: {
          messageId: MessageId.make("original-human-input"),
          role: "user",
          text: "Do the work",
          attachments: [],
        },
        runtimeMode: "approval-required",
        interactionMode: "default",
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );
    harness.setProviderSession({
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: instanceId,
      subagentRuntimeId: runtimeId,
      threadId,
      status: "ready",
      runtimeMode: "approval-required",
      createdAt: "2026-01-01T00:00:01.000Z",
      updatedAt: failedAt,
      codexRootTurnFailure: {
        turnId,
        providerThreadId: "native-context",
        observedAt: failedAt,
        category: "server",
      },
    });
    harness.emit({
      type: "turn.started",
      eventId: asEventId("ready-replay-start"),
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: instanceId,
      subagentRuntimeId: runtimeId,
      threadId,
      turnId,
      createdAt: "2026-01-01T00:00:01.000Z",
    });
    await harness.drain();
    const completion = {
      type: "turn.completed" as const,
      eventId: asEventId("ready-replay-failed"),
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: instanceId,
      subagentRuntimeId: runtimeId,
      threadId,
      turnId,
      createdAt: failedAt,
      payload: {
        state: "failed" as const,
        errorMessage: "Root failed",
        nativeContextAvailable: true as const,
        codexTransientFailure: "server" as const,
      },
    };
    harness.emit(completion);
    await harness.drain();
    const events = await Effect.runPromise(Stream.runCollect(harness.engine.readEvents(0)));
    const marker = events.find(
      (event) =>
        event.type === "thread.activity-appended" &&
        (event.payload.activity.payload as { recovery?: unknown } | undefined)?.recovery ===
          "codex-transient-root-failed",
    )!;
    expect(marker).toBeDefined();
    expect(
      await Effect.runPromise(harness.sql<{ actorKind: string; sourceKind: string }>`
      SELECT event.actor_kind AS "actorKind", recovery.source_kind AS "sourceKind"
      FROM orchestration_events AS event
      JOIN orchestration_codex_transient_recovery_intents AS recovery ON recovery.sequence = event.sequence
      WHERE event.sequence = ${marker.sequence}
    `),
    ).toEqual([{ actorKind: "server", sourceKind: "failure" }]);
    const currentThread = (await harness.readModel()).threads[0]!;
    gateInventory = true;
    harness.emit({ ...completion, eventId: asEventId("ready-replay-confirmation") });
    await Effect.runPromise(Deferred.await(reached));
    try {
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("server:ready-replay-recovery-intent"),
          threadId,
          message: {
            messageId: MessageId.make("ready-replay-continuation"),
            role: "user",
            text: "Continue current work",
            attachments: [],
          },
          runtimeMode: currentThread.runtimeMode,
          interactionMode: currentThread.interactionMode,
          modelSelection: currentThread.modelSelection,
          subagentLimits: currentThread.subagentLimits ?? {},
          createdAt: "2026-01-01T00:00:03.000Z",
          runtimeRecovery: {
            sourceEventSequence: marker.sequence,
            turnId,
            sessionUpdatedAt: failedAt,
            codexTransientFailure: {
              providerInstanceId: instanceId,
              subagentRuntimeId: runtimeId,
              chainSourceEventSequence: marker.sequence,
              retryAttempt: 0,
            },
          },
        }),
      );
      expect((await harness.readTurnStartBinding(threadId, null))?.messageId).toBe(
        "ready-replay-continuation",
      );
    } finally {
      await Effect.runPromise(Deferred.succeed(release, undefined));
    }
    await harness.drain();
    expect((await harness.readTurnStartBinding(threadId, null))?.messageId).toBe(
      "ready-replay-continuation",
    );
    expect((await harness.readModel()).threads[0]!.session).toMatchObject({
      status: "ready",
      activeTurnId: null,
      lastError: "Root failed",
      updatedAt: failedAt,
    });
    // No native start or ACK has associated this new root yet. Its early
    // failure/diagnostic must not consume the exact continuation input or
    // replace A's verified context tuple with an unbound error lifecycle.
    gateInventory = false;
    const earlyTurnId = asTurnId("ready-replay-terminal-before-ack");
    harness.emit({
      ...completion,
      eventId: asEventId("early-unbound-completion"),
      turnId: earlyTurnId,
      createdAt: "2026-01-01T00:00:04.000Z",
      payload: { state: "failed", errorMessage: "Early continuation failure" },
    });
    harness.emit({
      type: "runtime.error",
      eventId: asEventId("early-unbound-diagnostic"),
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: instanceId,
      subagentRuntimeId: runtimeId,
      threadId,
      turnId: earlyTurnId,
      createdAt: "2026-01-01T00:00:04.000Z",
      payload: { message: "Early continuation failure" },
    });
    await harness.drain();
    expect((await harness.readTurnStartBinding(threadId, null))?.messageId).toBe(
      "ready-replay-continuation",
    );
    expect((await harness.readModel()).threads[0]!.session).toMatchObject({
      status: "ready",
      activeTurnId: null,
      lastError: "Root failed",
      updatedAt: failedAt,
    });
    expect((await harness.readModel()).threads[0]!.latestTurn).toMatchObject({
      turnId,
      state: "error",
      completedAt: failedAt,
    });
    const afterIntentEvents = await Effect.runPromise(
      Stream.runCollect(harness.engine.readEvents(marker.sequence)),
    );
    const intent = afterIntentEvents.find((entry) => entry.type === "thread.turn-start-requested")!;
    const attemptOwnerId = "00000000-0000-4000-8000-000000000081";
    const acceptedAt = "2026-01-01T00:00:05.000Z";
    for (const [id, associatedTurn, payload] of [
      [
        `server:runtime-recovery-attempt:${intent.sequence}`,
        turnId,
        {
          recovery: "codex-transient-continuation-attempted",
          sourceEventSequence: marker.sequence,
          attemptOwnerId,
        },
      ],
      [
        codexTransientAcceptanceCommandId(threadId, earlyTurnId),
        earlyTurnId,
        {
          recovery: "codex-transient-continuation-accepted",
          recoveryIntentSequence: intent.sequence,
          attemptOwnerId,
          providerInstanceId: instanceId,
          subagentRuntimeId: runtimeId,
        },
      ],
    ] as const) {
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make(id),
          threadId,
          activity: {
            id: EventId.make(id),
            kind: "runtime.warning",
            tone: "info",
            summary: "Owned recovery fact",
            turnId: associatedTurn,
            payload,
            createdAt: acceptedAt,
          },
          createdAt: acceptedAt,
        }),
      );
    }
    // A real accepted receipt and fresh owner proof let the server bind B
    // directly as failed, without ever emitting a fictitious native start.
    const beforeAssociation = (await harness.readModel()).threads[0]!.session!;
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("server:terminal-before-ack-association"),
        threadId,
        expectedSubagentRuntimeId: runtimeId,
        expectedSessionLifecycle: {
          status: beforeAssociation.status,
          activeTurnId: beforeAssociation.activeTurnId,
          providerName: beforeAssociation.providerName,
          providerInstanceId: instanceId,
          subagentRuntimeId: runtimeId,
          updatedAt: failedAt,
        },
        session: {
          ...beforeAssociation,
          status: "ready",
          activeTurnId: null,
          lastError: "Early continuation failure",
          updatedAt: "2026-01-01T00:00:04.000Z",
        },
        codexFailedRoot: {
          turnId: earlyTurnId,
          previousTurnId: turnId,
          messageId: MessageId.make("ready-replay-continuation"),
          intentSequence: intent.sequence,
          requestedAt: "2026-01-01T00:00:03.000Z",
          completedAt: "2026-01-01T00:00:04.000Z",
        },
        createdAt: acceptedAt,
      }),
    );
    harness.setProviderSession({
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: instanceId,
      subagentRuntimeId: runtimeId,
      threadId,
      status: "ready",
      runtimeMode: "approval-required",
      createdAt: "2026-01-01T00:00:01.000Z",
      updatedAt: "2026-01-01T00:00:04.000Z",
      codexRootTurnFailure: {
        turnId: earlyTurnId,
        providerThreadId: "native-context",
        observedAt: "2026-01-01T00:00:04.000Z",
        category: "server",
      },
    });
    harness.emit({
      ...completion,
      eventId: asEventId("terminal-before-ack-owner-confirmation"),
      turnId: earlyTurnId,
      createdAt: "2026-01-01T00:00:04.000Z",
      payload: {
        state: "failed",
        errorMessage: "Early continuation failure",
        nativeContextAvailable: true,
        codexTransientFailure: "server",
      },
    });
    await harness.drain();
    const associated = (await harness.readModel()).threads[0]!;
    expect(associated.latestTurn).toMatchObject({
      turnId: earlyTurnId,
      state: "error",
      requestedAt: "2026-01-01T00:00:03.000Z",
      startedAt: null,
      completedAt: "2026-01-01T00:00:04.000Z",
    });
    expect(associated.session).toMatchObject({
      status: "ready",
      activeTurnId: null,
      lastError: "Early continuation failure",
    });
    expect(await harness.readTurnStartBinding(threadId, null)).toBeNull();
    expect((await harness.readTurnStartBinding(threadId, earlyTurnId))?.messageId).toBe(
      "ready-replay-continuation",
    );
    const associatedEvents = await Effect.runPromise(
      Stream.runCollect(harness.engine.readEvents(intent.sequence)),
    );
    const nextMarker = associatedEvents.find(
      (entry) =>
        entry.type === "thread.activity-appended" &&
        entry.payload.activity.turnId === earlyTurnId &&
        (entry.payload.activity.payload as { recovery?: unknown } | undefined)?.recovery ===
          "codex-transient-root-failed",
    )!;
    expect(nextMarker).toBeDefined();
    const chain = await Effect.runPromise(
      makeCodexTransientRecoveryChainReader.pipe(
        Effect.flatMap((read) =>
          read({
            threadId,
            turnId: earlyTurnId,
            sourceEventSequence: nextMarker.sequence,
            providerInstanceId: instanceId,
            subagentRuntimeId: runtimeId,
          }),
        ),
        Effect.provideService(SqlClient.SqlClient, harness.sql),
      ),
    );
    expect(chain).toEqual({
      status: "accepted",
      chainSourceEventSequence: marker.sequence,
      retryAttempt: 1,
      continuationOrdinal: 2,
    });
  });

  it("retains exact failed-root recovery through an earlier unscoped Codex system error", async () => {
    const harness = await createHarness();
    const threadId = asThreadId("thread-1");
    const turnId = asTurnId("system-error-before-root-failure");
    const instanceId = ProviderInstanceId.make("codex");
    const runtimeId = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000061");
    const startedAt = "2026-01-01T00:00:01.000Z";
    const diagnosticAt = "2026-01-01T00:00:02.123Z";
    const completedAt = "2026-01-01T00:00:02.124Z";
    const definitiveMessage = "The root response failed after native retries.";
    const identity = {
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: instanceId,
      subagentRuntimeId: runtimeId,
      threadId,
    };
    harness.setProviderSession({
      ...identity,
      status: "ready",
      runtimeMode: "approval-required",
      createdAt: startedAt,
      updatedAt: completedAt,
      lastError: definitiveMessage,
      codexRootTurnFailure: {
        turnId,
        providerThreadId: "private-system-error-native-conversation",
        observedAt: completedAt,
        category: "server",
      },
    });
    harness.emit({
      ...identity,
      type: "turn.started",
      eventId: asEventId("system-error-root-start"),
      turnId,
      createdAt: startedAt,
    });
    await harness.drain();

    // Codex reports the thread's systemError before the authoritative failed
    // turn. The former is intentionally unscoped; it cannot erase the exact
    // native root identity needed by the later definitive completion.
    harness.emit({
      ...identity,
      type: "thread.state.changed",
      eventId: asEventId("system-error-unscoped-thread-error"),
      createdAt: diagnosticAt,
      payload: { state: "error" },
    });
    harness.emit({
      ...identity,
      type: "runtime.error",
      eventId: asEventId("system-error-root-diagnostic"),
      turnId,
      createdAt: diagnosticAt,
      raw: {
        source: "codex.app-server.notification",
        method: "error",
        payload: { willRetry: false, error: { message: "A preliminary root diagnostic" } },
      },
      payload: { message: "A preliminary root diagnostic", class: "provider_error" },
    });
    await harness.drain();
    expect((await harness.readModel()).threads[0]!.session).toMatchObject({
      status: "running",
      activeTurnId: turnId,
    });
    harness.emit({
      ...identity,
      type: "turn.completed",
      eventId: asEventId("system-error-definitive-root-failure"),
      turnId,
      createdAt: completedAt,
      payload: {
        state: "failed",
        errorMessage: definitiveMessage,
        nativeContextAvailable: true,
        codexTransientFailure: "server",
      },
    });
    await harness.drain();
    const thread = (await harness.readModel()).threads[0]!;
    expect(thread.session).toMatchObject({
      status: "ready",
      activeTurnId: null,
      lastError: definitiveMessage,
      providerInstanceId: instanceId,
      subagentRuntimeId: runtimeId,
      updatedAt: completedAt,
    });
    expect(thread.latestTurn).toMatchObject({ turnId, state: "error", completedAt });
    const markers = thread.activities.filter(
      (activity) =>
        (activity.payload as { recovery?: unknown } | undefined)?.recovery ===
        "codex-transient-root-failed",
    );
    expect(markers).toHaveLength(1);
    expect(markers[0]?.payload).toEqual({
      recovery: "codex-transient-root-failed",
      providerInstanceId: instanceId,
      subagentRuntimeId: runtimeId,
      sessionUpdatedAt: completedAt,
    });
    expect(JSON.stringify(markers[0]?.payload)).not.toContain(
      "private-system-error-native-conversation",
    );

    // Replayed non-conclusive diagnostics may remain useful received history,
    // but are not evidence that the positively verified context died later.
    harness.emit({
      ...identity,
      type: "thread.state.changed",
      eventId: asEventId("system-error-delayed-thread-error"),
      createdAt: "2026-01-01T00:00:03.000Z",
      payload: { state: "error" },
    });
    await harness.drain();
    expect((await harness.readModel()).threads[0]!.session).toEqual(thread.session);
  });

  it.each([
    "unchanged-tuple",
    "stop-intent",
    "new-input",
    "other-account",
    "new-runtime",
    "other-latest-turn",
    "different-proof-time",
  ] as const)(
    "reconciles an already failed Codex diagnostic only with exact authority: %s",
    async (scenario) => {
      const harness = await createHarness();
      const threadId = asThreadId("thread-1");
      const turnId = asTurnId("preterminalized-system-error-root");
      const instanceId = ProviderInstanceId.make("codex");
      const runtimeId = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000071");
      const startedAt = "2026-01-01T00:00:01.000Z";
      const diagnosticAt = "2026-01-01T00:00:02.123Z";
      const completedAt = "2026-01-01T00:00:02.124Z";
      const definitiveMessage = "Definitive server-side root failure";
      const identity = {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: instanceId,
        subagentRuntimeId: runtimeId,
        threadId,
      };
      harness.setProviderSession({
        ...identity,
        status: "ready",
        runtimeMode: "approval-required",
        createdAt: startedAt,
        updatedAt: completedAt,
        codexRootTurnFailure: {
          turnId,
          providerThreadId: "private-preterminalized-native-conversation",
          observedAt: scenario === "different-proof-time" ? diagnosticAt : completedAt,
          category: "server",
        },
      });
      harness.emit({
        ...identity,
        type: "turn.started",
        eventId: asEventId("preterminalized-system-error-start"),
        turnId,
        createdAt: startedAt,
      });
      await harness.drain();

      // Reproduce the old build's committed public tuple directly: the exact
      // root has already become failed at the preliminary diagnostic timestamp.
      // Native availability is not enough to reconcile this historical tuple:
      // its diagnostic publication time is not the definitive failure time.
      // Do not relax the existing exact-publication fence or infer authority.
      const startedSession = (await harness.readModel()).threads[0]!.session!;
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("preterminalized-system-error-public-tuple"),
          threadId,
          session: {
            ...startedSession,
            status: "error",
            activeTurnId: null,
            lastError: "Provider thread error",
            updatedAt: diagnosticAt,
          },
          createdAt: diagnosticAt,
        }),
      );
      const failedSession = (await harness.readModel()).threads[0]!.session!;
      if (scenario === "stop-intent") {
        // Stop authority exists as soon as the client command commits, before
        // the asynchronous provider close can publish a stopped session tuple.
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.session.stop",
            commandId: CommandId.make("preterminalized-system-error-stop"),
            threadId,
            createdAt: "2026-01-01T00:00:02.1235Z",
          }),
        );
      } else if (scenario === "new-input") {
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.turn.start",
            commandId: CommandId.make("preterminalized-system-error-new-input"),
            threadId,
            message: {
              messageId: asMessageId("preterminalized-system-error-new-input-message"),
              role: "user",
              text: "New explicit input",
              attachments: [],
            },
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            runtimeMode: "approval-required",
            createdAt: "2026-01-01T00:00:02.1235Z",
          }),
        );
      } else if (scenario === "other-account" || scenario === "new-runtime") {
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("preterminalized-system-error-replacement-owner"),
            threadId,
            session: {
              ...failedSession,
              providerInstanceId:
                scenario === "other-account" ? ProviderInstanceId.make("codex-other") : instanceId,
              subagentRuntimeId:
                scenario === "new-runtime"
                  ? SubagentRuntimeId.make("00000000-0000-4000-8000-000000000072")
                  : runtimeId,
              updatedAt: "2026-01-01T00:00:02.1235Z",
            },
            createdAt: "2026-01-01T00:00:02.1235Z",
          }),
        );
      } else if (scenario === "other-latest-turn") {
        harness.emit({
          ...identity,
          type: "turn.started",
          eventId: asEventId("preterminalized-system-error-new-root"),
          turnId: asTurnId("preterminalized-newer-root"),
          createdAt: "2026-01-01T00:00:02.1235Z",
        });
        await harness.drain();
      }
      const beforeCompletion = (await harness.readModel()).threads[0]!;
      const completion = {
        ...identity,
        type: "turn.completed" as const,
        eventId: asEventId("preterminalized-system-error-definitive"),
        turnId,
        createdAt: completedAt,
        payload: {
          state: "failed" as const,
          errorMessage: definitiveMessage,
          nativeContextAvailable: true as const,
          codexTransientFailure: "server" as const,
        },
      };
      harness.emit(completion);
      await harness.drain();
      const afterCompletion = (await harness.readModel()).threads[0]!;
      const markers = afterCompletion.activities.filter(
        (activity) =>
          (activity.payload as { recovery?: unknown } | undefined)?.recovery ===
          "codex-transient-root-failed",
      );
      expect(afterCompletion.session).toEqual(beforeCompletion.session);
      expect(afterCompletion.latestTurn).toEqual(beforeCompletion.latestTurn);
      expect(markers).toHaveLength(0);
    },
  );

  it.each(["stopped", "new-turn", "new-runtime"] as const)(
    "does not let a completion with absent generation evidence overwrite a %s lifecycle",
    async (replacement) => {
      const terminalDispatchStarted = Effect.runSync(Deferred.make<void>());
      const releaseTerminalDispatch = Effect.runSync(Deferred.make<void>());
      const threadId = asThreadId("thread-1");
      const turnId = asTurnId("original-grok-turn");
      const newTurnId = asTurnId("new-grok-turn");
      const runtimeId = "00000000-0000-4000-8000-000000000002";
      const startedAt = "2026-01-01T00:00:01.000Z";
      const replacedAt = "2026-01-01T00:00:03.000Z";
      const session = {
        threadId,
        status: "running" as const,
        providerName: "grok",
        providerInstanceId: ProviderInstanceId.make("grok"),
        subagentRuntimeId: null,
        runtimeMode: "approval-required" as const,
        activeTurnId: turnId,
        lastError: null,
        updatedAt: startedAt,
      };
      const harness = await createHarness({
        dispatchGate: (command, dispatch) =>
          command.type === "thread.session.set" &&
          String(command.commandId).includes(":late-absent-generation-completion:")
            ? Deferred.succeed(terminalDispatchStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseTerminalDispatch)),
                Effect.andThen(dispatch(command)),
              )
            : dispatch(command),
      });
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("running-without-generation"),
          threadId,
          session,
          createdAt: startedAt,
        }),
      );
      harness.emit({
        type: "turn.completed",
        eventId: asEventId("late-absent-generation-completion"),
        provider: ProviderDriverKind.make("grok"),
        providerInstanceId: session.providerInstanceId,
        threadId,
        turnId,
        createdAt: "2026-01-01T00:00:02.000Z",
        payload: { state: "completed" },
      });
      await Effect.runPromise(Deferred.await(terminalDispatchStarted));

      // The completion already captured the old SQL shell. Let an actual
      // competing lifecycle commit before the observed command enters the
      // serialized engine. Normalizing missing evidence must never turn it
      // into authority over Stop, a newer turn, or a concrete native generation.
      const replacementSession = {
        ...session,
        status: replacement === "stopped" ? ("stopped" as const) : ("running" as const),
        activeTurnId:
          replacement === "stopped" ? null : replacement === "new-turn" ? newTurnId : turnId,
        subagentRuntimeId: replacement === "new-runtime" ? runtimeId : null,
        updatedAt: replacedAt,
      };
      try {
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("replacement-lifecycle"),
            threadId,
            session: replacementSession,
            createdAt: replacedAt,
          }),
        );
      } finally {
        // Even an assertion/dispatch failure must release the ingestion fiber
        // so scoped cleanup never waits on a fixture-owned barrier.
        await Effect.runPromise(Deferred.succeed(releaseTerminalDispatch, undefined));
      }
      await harness.drain();
      const thread = (await harness.readModel()).threads[0]!;
      expect(thread.session).toMatchObject({
        status: replacementSession.status,
        activeTurnId: replacementSession.activeTurnId,
        updatedAt: replacedAt,
      });
      expect(thread.session?.subagentRuntimeId ?? null).toBe(replacementSession.subagentRuntimeId);
      expect(
        (await Effect.runPromise(harness.engine.diagnosticsSnapshot)).rejectedCommandCount,
      ).toBe(1);
    },
  );

  it.each(["task.progress", "session.exited", "turn.started", "session.state.changed"] as const)(
    "keeps stale %s history without replacing current runtime generation or parent liveness",
    async (type) => {
      const harness = await createHarness();
      const threadId = asThreadId("thread-1");
      const currentId = "00000000-0000-4000-8000-000000000002";
      const oldId = "00000000-0000-4000-8000-000000000001";
      const at = "2026-01-01T00:00:01.000Z";
      const session = {
        threadId,
        status: "ready" as const,
        providerName: "codex",
        providerInstanceId: ProviderInstanceId.make("codex"),
        subagentRuntimeId: currentId,
        runtimeMode: "approval-required" as const,
        activeTurnId: null,
        lastError: null,
        updatedAt: at,
      };
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("current-native-runtime"),
          threadId,
          session,
          createdAt: at,
        }),
      );
      harness.setProviderSession({
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: session.providerInstanceId,
        threadId,
        subagentRuntimeId: currentId,
        status: "ready",
        runtimeMode: "approval-required",
        createdAt: at,
        updatedAt: at,
      });
      const base = {
        type,
        eventId: asEventId(`stale-runtime-${type}`),
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: session.providerInstanceId,
        threadId,
        turnId: asTurnId("old-turn"),
        subagentRuntimeId: oldId,
        createdAt: "2026-01-01T00:00:02.000Z",
      };
      harness.emit({
        ...base,
        payload:
          type === "task.progress"
            ? {
                taskId: RuntimeTaskId.make("child-task"),
                summary: "Working",
                subagent: { threadId: "child", runtimeId: oldId, status: "active" },
              }
            : type === "session.state.changed"
              ? { state: "ready" }
              : {},
      } as ProviderRuntimeEvent);
      harness.emit({
        type: "runtime.warning",
        eventId: asEventId("generation-barrier"),
        provider: ProviderDriverKind.make("codex"),
        threadId,
        createdAt: at,
        payload: { message: "Generation test barrier" },
      });
      await waitForThread(harness.readModel, (thread) =>
        thread.activities.some((activity) => activity.id === "generation-barrier"),
      );
      const thread = (await harness.readModel()).threads[0]!;
      expect(thread.session).toMatchObject({
        subagentRuntimeId: currentId,
        status: "ready",
        activeTurnId: null,
      });
      if (type === "task.progress")
        expect(thread.activities.some((activity) => activity.id === `stale-runtime-${type}`)).toBe(
          false,
        );
    },
  );

  it("does not let obsolete replay displace current child progress or completion in a persisted snapshot", async () => {
    const harness = await createHarness();
    const threadId = asThreadId("thread-1");
    const currentId = "00000000-0000-4000-8000-000000000002";
    const oldId = "00000000-0000-4000-8000-000000000001";
    const at = "2026-01-01T00:00:01.000Z";
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("snapshot-current-context"),
        threadId,
        session: {
          threadId,
          status: "ready",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          subagentRuntimeId: currentId,
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: at,
        },
        createdAt: at,
      }),
    );
    for (const [label, generation] of [
      ["current", currentId],
      ["obsolete", oldId],
      ["legacy", undefined],
    ] as const) {
      for (const type of ["task.progress", "task.completed"] as const)
        harness.emit({
          type,
          eventId: asEventId(`${label}-${type}`),
          provider: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          threadId,
          turnId: asTurnId("same-owner-turn"),
          ...(generation === undefined ? {} : { subagentRuntimeId: generation }),
          createdAt: at,
          payload: {
            taskId: RuntimeTaskId.make("same-child-task"),
            summary: "Observed child state",
            status: "completed",
            subagent: {
              threadId: "same-child",
              ...(generation === undefined ? {} : { runtimeId: generation }),
              status: type === "task.completed" ? "completed" : "active",
            },
          },
        });
    }
    harness.emit({
      type: "runtime.warning",
      eventId: asEventId("snapshot-generation-barrier"),
      provider: ProviderDriverKind.make("codex"),
      threadId,
      createdAt: at,
      payload: { message: "Snapshot test barrier" },
    });
    await waitForThread(harness.readModel, (thread) =>
      thread.activities.some((activity) => activity.id === "snapshot-generation-barrier"),
    );
    for (let replay = 0; replay < 2; replay += 1) {
      const activities = (await harness.readModel()).threads[0]!.activities.filter(
        (activity) => activity.kind === "task.progress" || activity.kind === "task.completed",
      );
      expect(activities.map((activity) => activity.id)).toEqual([
        "current-task.progress",
        "current-task.completed",
      ]);
      expect(
        activities.every(
          (activity) =>
            (activity.payload as { subagent: { runtimeId: string } }).subagent.runtimeId ===
            currentId,
        ),
      ).toBe(true);
    }
  });

  it("fences a task activity queued before a native runtime replacement", async () => {
    const gateStarted = Effect.runSync(Deferred.make<void>());
    const release = Effect.runSync(Deferred.make<void>());
    let gated = false;
    const harness = await createHarness({
      dispatchGate: (command, dispatch) => {
        if (
          gated ||
          command.type !== "thread.activity.append" ||
          command.activity.kind !== "task.progress"
        )
          return dispatch(command);
        gated = true;
        return Deferred.succeed(gateStarted, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.andThen(dispatch(command)),
        );
      },
    });
    const threadId = asThreadId("thread-1");
    const oldId = "00000000-0000-4000-8000-000000000001";
    const newId = "00000000-0000-4000-8000-000000000002";
    const at = "2026-01-01T00:00:01.000Z";
    const session = {
      threadId,
      status: "ready" as const,
      providerName: "codex",
      providerInstanceId: ProviderInstanceId.make("codex"),
      runtimeMode: "approval-required" as const,
      activeTurnId: null,
      lastError: null,
      updatedAt: at,
    };
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("before-activity-race"),
        threadId,
        session: { ...session, subagentRuntimeId: oldId },
        createdAt: at,
      }),
    );
    harness.emit({
      type: "task.progress",
      eventId: asEventId("racing-old-task"),
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: session.providerInstanceId,
      threadId,
      turnId: asTurnId("old-parent"),
      subagentRuntimeId: oldId,
      createdAt: at,
      payload: {
        taskId: RuntimeTaskId.make("child-task"),
        summary: "Working",
        subagent: { threadId: "child", runtimeId: oldId, status: "active" },
      },
    });
    await Effect.runPromise(Deferred.await(gateStarted));
    try {
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("replacement-during-task-admission"),
          threadId,
          session: { ...session, subagentRuntimeId: newId },
          createdAt: at,
        }),
      );
    } finally {
      await Effect.runPromise(Deferred.succeed(release, undefined));
    }
    harness.emit({
      type: "runtime.warning",
      eventId: asEventId("task-race-barrier"),
      provider: ProviderDriverKind.make("codex"),
      threadId,
      createdAt: at,
      payload: { message: "Task race barrier" },
    });
    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some((activity) => activity.id === "task-race-barrier"),
    );
    expect(thread.activities.some((activity) => activity.id === "racing-old-task")).toBe(false);
    expect(thread.session?.subagentRuntimeId).toBe(newId);
  });

  it.each([
    { driver: "claudeAgent", formerContext: 500_000 },
    { driver: "claudeAgent", formerContext: null },
    { driver: "grok", formerContext: 500_000 },
    { driver: "grok", formerContext: null },
    { driver: "codex", formerContext: 500_000 },
    { driver: "codex", formerContext: null },
  ] as const)(
    "binds recorded context ($formerContext) to the Codex driver during same-ID $driver lifecycle replacement",
    async ({ driver, formerContext }) => {
      const observedCommands: OrchestrationCommand[] = [];
      const harness = await createHarness({
        dispatchGate: (command, dispatch) => {
          observedCommands.push(command);
          return dispatch(command);
        },
      });
      const threadId = asThreadId("thread-1");
      const instanceId = ProviderInstanceId.make("same-id-driver-owner");
      const at = "2026-01-01T00:00:01.000Z";
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("context-before-driver-replacement"),
          threadId,
          session: {
            threadId,
            providerName: "codex",
            providerInstanceId: instanceId,
            subagentRuntimeId: null,
            codexContextWindowOverride: formerContext,
            codexAutoCompactTokenLimit: formerContext,
            status: "ready",
            runtimeMode: "approval-required",
            activeTurnId: null,
            lastError: null,
            updatedAt: at,
          },
          createdAt: at,
        }),
      );
      harness.setProviderSession({
        threadId,
        provider: ProviderDriverKind.make(driver),
        providerInstanceId: instanceId,
        status: "ready",
        runtimeMode: "approval-required",
        createdAt: at,
        updatedAt: at,
      });
      harness.emit({
        type: "session.state.changed",
        eventId: asEventId("same-id-driver-context-lifecycle"),
        threadId,
        provider: ProviderDriverKind.make(driver),
        providerInstanceId: instanceId,
        createdAt: "2026-01-01T00:00:02.000Z",
        payload: { state: "ready" },
      });
      const thread = await waitForThread(
        harness.readModel,
        (entry) =>
          entry.session?.providerName === driver &&
          entry.session.updatedAt === "2026-01-01T00:00:02.000Z",
      );
      const lifecycle = observedCommands.find(
        (command) =>
          command.type === "thread.session.set" &&
          String(command.commandId).includes(
            ":same-id-driver-context-lifecycle:thread-session-set",
          ),
      );
      expect(lifecycle?.type).toBe("thread.session.set");
      if (driver === "codex") {
        expect(thread.session?.codexContextWindowOverride).toBe(formerContext);
        // A legacy unknown generation cannot substantiate the newer opening
        // request proof even when its historical context is retained.
        expect(thread.session).not.toHaveProperty("codexAutoCompactTokenLimit");
        if (lifecycle?.type === "thread.session.set")
          expect(lifecycle.session.codexContextWindowOverride).toBe(formerContext);
        if (lifecycle?.type === "thread.session.set")
          expect(lifecycle.session).not.toHaveProperty("codexAutoCompactTokenLimit");
      } else {
        // Reusing an account identifier does not rebind a Codex-only setting
        // to another native driver, even when legacy generation is unknown.
        expect(thread.session).not.toHaveProperty("codexContextWindowOverride");
        expect(thread.session).not.toHaveProperty("codexAutoCompactTokenLimit");
        if (lifecycle?.type === "thread.session.set")
          expect(lifecycle.session).not.toHaveProperty("codexContextWindowOverride");
        if (lifecycle?.type === "thread.session.set")
          expect(lifecycle.session).not.toHaveProperty("codexAutoCompactTokenLimit");
      }
      expect(thread.session).toMatchObject({
        providerInstanceId: instanceId,
        status: "ready",
        activeTurnId: null,
        lastError: null,
      });
    },
  );

  it.each([500_000, null] as const)(
    "does not rebind recorded context configuration (%s) during generation-only adoption",
    async (formerContext) => {
      const observedCommands: OrchestrationCommand[] = [];
      const harness = await createHarness({
        dispatchGate: (command, dispatch) => {
          observedCommands.push(command);
          return dispatch(command);
        },
      });
      const threadId = asThreadId("thread-1");
      const instanceId = ProviderInstanceId.make("codex");
      const runtimeId = "00000000-0000-4000-8000-000000000003";
      const at = "2026-01-01T00:00:01.000Z";
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("recorded-context-before-adoption"),
          threadId,
          session: {
            threadId,
            providerName: "codex",
            providerInstanceId: instanceId,
            subagentRuntimeId: null,
            codexContextWindowOverride: formerContext,
            codexAutoCompactTokenLimit: formerContext,
            status: "ready",
            runtimeMode: "approval-required",
            activeTurnId: null,
            lastError: "Recorded terminal diagnostic",
            updatedAt: at,
          },
          createdAt: at,
        }),
      );
      harness.setProviderSession({
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: instanceId,
        threadId,
        subagentRuntimeId: runtimeId,
        codexContextWindowOverride: 700_000,
        status: "running",
        runtimeMode: "approval-required",
        activeTurnId: asTurnId("separate-native-parent"),
        createdAt: at,
        updatedAt: at,
      });
      harness.emit({
        type: "task.progress",
        eventId: asEventId("new-generation-context-observation"),
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: instanceId,
        threadId,
        turnId: asTurnId("separate-native-parent"),
        subagentRuntimeId: runtimeId,
        createdAt: "2026-01-01T00:00:02.000Z",
        payload: {
          taskId: RuntimeTaskId.make("new-generation-context-child"),
          summary: "Working",
          subagent: { threadId: "new-generation-child", runtimeId, status: "active" },
        },
      });
      const thread = await waitForThread(
        harness.readModel,
        (entry) =>
          entry.session?.subagentRuntimeId === runtimeId &&
          entry.activities.some((activity) => activity.id === "new-generation-context-observation"),
      );
      const adoption = observedCommands.find(
        (command) =>
          command.type === "thread.session.set" &&
          String(command.commandId).includes(":subagent-runtime-observation"),
      );
      expect(adoption?.type).toBe("thread.session.set");
      if (adoption?.type === "thread.session.set")
        expect(adoption.session).not.toHaveProperty("codexContextWindowOverride");
      if (adoption?.type === "thread.session.set")
        expect(adoption.session).not.toHaveProperty("codexAutoCompactTokenLimit");
      // Inventory qualifies the generation only. It cannot copy a previous
      // setting or invent a configuration observation for this separate path.
      expect(thread.session?.codexContextWindowOverride).toBeUndefined();
      expect(thread.session).not.toHaveProperty("codexAutoCompactTokenLimit");
      expect(thread.session).toMatchObject({
        status: "ready",
        activeTurnId: null,
        lastError: "Recorded terminal diagnostic",
        updatedAt: at,
      });
    },
  );

  it("reconfirms a disconnected child's progress from current inventory without a new turn", async () => {
    const harness = await createHarness();
    const threadId = asThreadId("thread-1");
    const runtimeId = "00000000-0000-4000-8000-000000000001";
    const at = "2026-01-01T00:00:01.000Z";
    const instanceId = ProviderInstanceId.make("codex");
    const turnId = asTurnId("surviving-root");
    harness.setProviderSession({
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: instanceId,
      threadId,
      subagentRuntimeId: runtimeId,
      status: "running",
      runtimeMode: "approval-required",
      activeTurnId: turnId,
      createdAt: at,
      updatedAt: at,
    });
    harness.emit({
      type: "task.progress",
      eventId: asEventId("reconfirmed-child"),
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: instanceId,
      threadId,
      turnId,
      subagentRuntimeId: runtimeId,
      createdAt: at,
      payload: {
        taskId: RuntimeTaskId.make("child-task"),
        summary: "Working",
        subagent: { threadId: "child", runtimeId, status: "active" },
      },
    });
    const thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.session?.subagentRuntimeId === runtimeId &&
        entry.activities.some((activity) => activity.id === "reconfirmed-child"),
    );
    expect(thread.session).toMatchObject({
      status: "ready",
      activeTurnId: null,
      subagentRuntimeId: runtimeId,
    });
  });

  it.each([
    { knownContext: false, childProof: undefined },
    { knownContext: true, childProof: undefined },
    { knownContext: false, childProof: "00000000-0000-4000-8000-000000000002" },
    { knownContext: true, childProof: "00000000-0000-4000-8000-000000000002" },
  ])(
    "retains passive child metadata without parent liveness or context adoption ($knownContext, $childProof)",
    async ({ knownContext, childProof }) => {
      const harness = await createHarness();
      const threadId = asThreadId("thread-1");
      const runtimeId = "00000000-0000-4000-8000-000000000001";
      const at = "2026-01-01T00:00:01.000Z";
      const instanceId = ProviderInstanceId.make("codex");
      const turnId = asTurnId("passive-metadata-parent");
      const status = knownContext ? ("running" as const) : ("ready" as const);
      const activeTurnId = knownContext ? turnId : null;
      const lastError = knownContext ? "Waiting for provider confirmation" : null;
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("passive-child-parent"),
          threadId,
          session: {
            threadId,
            status,
            providerName: "codex",
            providerInstanceId: instanceId,
            subagentRuntimeId: knownContext ? runtimeId : null,
            runtimeMode: "approval-required",
            activeTurnId,
            lastError,
            updatedAt: at,
          },
          createdAt: at,
        }),
      );
      // Even a matching registered parent does not promote an idle child's saved
      // metadata into independently observed active work. The known case has a
      // pending observation error so an accidental live-work refresh would clear
      // it; the unknown case must not adopt the registered native generation.
      harness.setProviderSession({
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: instanceId,
        threadId,
        subagentRuntimeId: runtimeId,
        status: "running",
        runtimeMode: "approval-required",
        activeTurnId: turnId,
        createdAt: at,
        updatedAt: at,
      });
      harness.emit({
        type: "task.progress",
        eventId: asEventId("passive-child-metadata"),
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: instanceId,
        threadId,
        turnId,
        subagentRuntimeId: runtimeId,
        createdAt: at,
        payload: {
          taskId: RuntimeTaskId.make("child-task"),
          summary: "Child renamed",
          subagent: {
            threadId: "child",
            label: "Updated child name",
            ...(childProof === undefined ? {} : { runtimeId: childProof }),
            status: "active",
          },
        },
      });
      const thread = await waitForThread(harness.readModel, (entry) =>
        entry.activities.some((activity) => activity.id === "passive-child-metadata"),
      );
      expect(thread.session).toMatchObject({ status, activeTurnId, lastError });
      expect(thread.session?.subagentRuntimeId ?? null).toBe(knownContext ? runtimeId : null);
      const metadata = thread.activities.find(
        (activity) => activity.id === "passive-child-metadata",
      )!;
      expect(metadata.payload).toMatchObject({ subagent: { label: "Updated child name" } });
    },
  );

  it("adopts runtime readiness only after exact current native registration", async () => {
    const harness = await createHarness();
    const threadId = asThreadId("thread-1");
    const runtimeId = "00000000-0000-4000-8000-000000000001";
    const instanceId = ProviderInstanceId.make("codex");
    const at = "2026-01-01T00:00:01.000Z";
    const emitReady = (id: string) =>
      harness.emit({
        type: "session.state.changed",
        eventId: asEventId(id),
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: instanceId,
        threadId,
        subagentRuntimeId: runtimeId,
        createdAt: at,
        payload: { state: "ready" },
      });
    emitReady("not-yet-registered");
    harness.emit({
      type: "runtime.warning",
      eventId: asEventId("readiness-barrier"),
      provider: ProviderDriverKind.make("codex"),
      threadId,
      createdAt: at,
      payload: { message: "Readiness test barrier" },
    });
    await waitForThread(harness.readModel, (thread) =>
      thread.activities.some((activity) => activity.id === "readiness-barrier"),
    );
    expect((await harness.readModel()).threads[0]?.session?.subagentRuntimeId).toBeUndefined();
    harness.setProviderSession({
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: instanceId,
      threadId,
      subagentRuntimeId: runtimeId,
      status: "ready",
      runtimeMode: "approval-required",
      createdAt: at,
      updatedAt: at,
    });
    emitReady("now-registered");
    await waitForThread(
      harness.readModel,
      (thread) => thread.session?.subagentRuntimeId === runtimeId,
    );
  });

  it("drops an event queued behind in-flight work when hard-delete retirement fences ingestion", async () => {
    const firstDispatchStarted = Effect.runSync(Deferred.make<void>());
    const releaseFirstDispatch = Effect.runSync(Deferred.make<void>());
    let gated = false;
    const harness = await createHarness({
      dispatchGate: (command, dispatch) => {
        if (command.type !== "thread.activity.append" || gated) {
          return dispatch(command);
        }
        gated = true;
        return Deferred.succeed(firstDispatchStarted, undefined).pipe(
          Effect.andThen(Deferred.await(releaseFirstDispatch)),
          Effect.andThen(dispatch(command)),
        );
      },
    });
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "task.started",
      eventId: asEventId("evt-hard-delete-ingestion-in-flight"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-hard-delete-ingestion"),
      payload: {
        taskId: "task-in-flight",
        taskType: "plan",
      },
    });
    await Effect.runPromise(Deferred.await(firstDispatchStarted));

    // The worker is blocked on the first dispatch, so this provider event is
    // necessarily pending when retirement begins.
    harness.emit({
      type: "task.started",
      eventId: asEventId("evt-hard-delete-ingestion-queued"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-hard-delete-ingestion"),
      payload: {
        taskId: "task-queued",
        taskType: "plan",
      },
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const retirement = yield* harness
          .retireThreadForHardDelete({ threadId: asThreadId("thread-1") })
          .pipe(Effect.forkChild({ startImmediately: true }));
        // Cache.set precedes drain in the retirement fiber. Yielding once lets
        // it establish the fence while the first worker item remains blocked.
        yield* Effect.yieldNow;
        yield* Deferred.succeed(releaseFirstDispatch, undefined);
        yield* Fiber.join(retirement);
      }),
    );

    const thread = (await harness.readModel()).threads.find(
      (entry) => entry.id === asThreadId("thread-1"),
    );
    expect(thread?.activities.map((activity) => activity.id)).toEqual([
      asEventId("evt-hard-delete-ingestion-in-flight"),
    ]);

    // Events arriving after the fence remain ignored as well.
    harness.emit({
      type: "task.started",
      eventId: asEventId("evt-hard-delete-ingestion-late"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-hard-delete-ingestion"),
      payload: {
        taskId: "task-late",
        taskType: "plan",
      },
    });
    await harness.drain();
    const afterLateEvent = (await harness.readModel()).threads.find(
      (entry) => entry.id === asThreadId("thread-1"),
    );
    expect(afterLateEvent?.activities.map((activity) => activity.id)).toEqual([
      asEventId("evt-hard-delete-ingestion-in-flight"),
    ]);
  });

  it("does not acknowledge billing or later replay cursors until accounting commits", async () => {
    const entered = Effect.runSync(Deferred.make<void>());
    const release = Effect.runSync(Deferred.make<void>());
    let settlements = 0;
    const harness = await createHarness({
      recordAccounting: (_provider, _snapshot, observedAtMs) =>
        Effect.gen(function* () {
          expect(observedAtMs).toBe(Date.parse("2026-01-01T00:00:00.000Z"));
          settlements += 1;
          yield* Deferred.succeed(entered, undefined);
          yield* Deferred.await(release);
        }),
    });
    await harness.setDurableProviderDaemonCursor(10);
    const accounting: ProviderRuntimeEvent = attachProviderDaemonRuntimeEventCursor(
      {
        type: "thread.usage-accounting.updated",
        eventId: asEventId("billing-before-cursor"),
        provider: ProviderDriverKind.make("claudeAgent"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        payload: {
          scopeId: "10000000-0000-4000-8000-000000000000",
          revision: 1,
          completeness: "complete",
          models: [],
        },
      },
      2000,
    );
    harness.emit(accounting);
    await Effect.runPromise(Deferred.await(entered));
    // A duplicate plus a later event must remain behind this uncommitted
    // settlement, including when a checkpoint threshold has already elapsed.
    harness.emit(accounting);
    harness.emit(
      withDaemonCursor(
        {
          type: "task.started",
          eventId: asEventId("after-billing-cursor"),
          provider: ProviderDriverKind.make("codex"),
          threadId: asThreadId("thread-1"),
          createdAt: "2026-01-01T00:00:01.000Z",
          payload: { taskId: "after-billing", taskType: "plan" },
        },
        4000,
      ),
    );
    await waitForEventLoopTurn();
    expect(await harness.readDurableProviderDaemonCursor()).toBe(10);
    await Effect.runPromise(Deferred.succeed(release, undefined));
    await harness.drain();
    expect(settlements).toBe(1);
    expect(await harness.readDurableProviderDaemonCursor()).toBe(4000);
  });

  it("yields a Node macrotask while draining synchronous provider catch-up work", async () => {
    const eventCount = 6;
    let processedActivityCount = 0;
    let observedActivityCount = -1;
    let resolveMacrotask!: () => void;
    const macrotaskObserved = new Promise<void>((resolve) => {
      resolveMacrotask = resolve;
    });
    const harness = await createHarness({
      dispatchGate: (command, dispatch) => {
        if (command.type !== "thread.activity.append") {
          return dispatch(command);
        }
        processedActivityCount += 1;
        if (processedActivityCount === 1) {
          setImmediate(() => {
            observedActivityCount = processedActivityCount;
            resolveMacrotask();
          });
        }

        // Node SQLite is synchronous. Model one projection turn that exceeds
        // the shared elapsed-time budget so the worker must explicitly yield
        // the event loop before it drains the remaining replay records.
        const busyUntil = performance.now() + 10;
        while (performance.now() < busyUntil) {
          // Intentionally synchronous test work.
        }
        return dispatch(command);
      },
    });
    const now = "2026-01-01T00:00:00.000Z";

    for (let index = 0; index < eventCount; index += 1) {
      harness.emit({
        type: "task.started",
        eventId: asEventId(`evt-ingestion-fairness-${index}`),
        provider: ProviderDriverKind.make("codex"),
        createdAt: now,
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-ingestion-fairness"),
        payload: {
          taskId: `task-ingestion-fairness-${index}`,
          taskType: "plan",
        },
      });
    }

    await Promise.all([macrotaskObserved, harness.drain()]);
    expect(observedActivityCount).toBeGreaterThanOrEqual(1);
    expect(observedActivityCount).toBeLessThan(eventCount);
    expect(processedActivityCount).toBe(eventCount);
  });

  it("checkpoints a sub-interval replay before admitting its next work turn", async () => {
    let monotonicNowMs = 0;
    vi.spyOn(performance, "now").mockImplementation(() => monotonicNowMs);
    let activityCount = 0;
    let releaseSecondDispatch!: () => void;
    let observeSecondDispatch!: () => void;
    const secondDispatchEntered = new Promise<void>((resolve) => {
      observeSecondDispatch = resolve;
    });
    const secondDispatchRelease = new Promise<void>((resolve) => {
      releaseSecondDispatch = resolve;
    });
    const harness = await createHarness({
      dispatchGate: (command, dispatch) => {
        if (command.type !== "thread.activity.append") {
          return dispatch(command);
        }
        activityCount += 1;
        if (activityCount === 1) {
          // Advance the exact monotonic clock consumed by production work-turn
          // accounting. This avoids a host-speed race and preserves the
          // intended one-record replay-bound assertion without a busy spin.
          monotonicNowMs = PROVIDER_PIPELINE_POLICY.workTurnMaxElapsedMs + 1;
          return dispatch(command);
        }
        observeSecondDispatch();
        return Effect.promise(() => secondDispatchRelease).pipe(Effect.andThen(dispatch(command)));
      },
    });
    const now = "2026-01-01T00:00:00.000Z";
    const makeEvent = (index: number, cursor: number) =>
      withDaemonCursor(
        {
          type: "task.started",
          eventId: asEventId(`evt-bounded-cursor-${index}`),
          provider: ProviderDriverKind.make("codex"),
          createdAt: now,
          threadId: asThreadId("thread-1"),
          turnId: asTurnId("turn-bounded-cursor"),
          payload: {
            taskId: RuntimeTaskId.make(`task-bounded-cursor-${index}`),
            taskType: "plan",
          },
        },
        cursor,
      );

    harness.emit(makeEvent(1, 100));
    harness.emit(makeEvent(2, 101));
    await secondDispatchEntered;

    // The second event has not reached its durable dispatch point. The first
    // event nevertheless crossed a real work-turn boundary and must already
    // be recoverable without waiting for 900 more journal records or a graceful
    // scope finalizer.
    expect(await harness.readDurableProviderDaemonCursor()).toBe(100);

    releaseSecondDispatch();
    await harness.drain();
    // Event 2 completed inside the next bounded work turn, so the durable
    // cursor intentionally stays at the last checkpoint. A restart replays
    // this one-record overlap rather than losing an uncheckpointed event.
    expect(await harness.readDurableProviderDaemonCursor()).toBe(100);
  });

  it("replays durable overlap to rebuild an unflushed assistant coalescer after restart", async () => {
    // Keep this overlap test independent of CI host speed. Its contract is the
    // cursor-count boundary: event 2,000 checkpoints, while 2,001 remains in
    // the bounded replay window until graceful disposal. A slow runner must
    // not accidentally cross the separate elapsed-time boundary first.
    vi.spyOn(performance, "now").mockReturnValue(0);
    const databasePath = path.join(
      makeTempDir("t3-provider-ingestion-restart-"),
      "orchestration.sqlite",
    );
    const harnessOptions = {
      databasePath,
      serverSettings: { enableAssistantStreaming: true },
    } as const;
    const firstHarness = await createHarness(harnessOptions);
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = asThreadId("thread-1");
    const turnId = asTurnId("turn-replay-coalescer");
    const itemId = asItemId("item-replay-coalescer");

    firstHarness.emit(
      withDaemonCursor(
        {
          type: "turn.started",
          eventId: asEventId("evt-replay-coalescer-started"),
          provider: ProviderDriverKind.make("codex"),
          createdAt: now,
          threadId,
          turnId,
        },
        999,
      ),
    );
    firstHarness.emit(
      withDaemonCursor(
        {
          type: "content.delta",
          eventId: asEventId("evt-replay-coalescer-first"),
          provider: ProviderDriverKind.make("codex"),
          createdAt: now,
          threadId,
          turnId,
          itemId,
          payload: {
            streamKind: "assistant_text",
            delta: "first",
          },
        },
        1_000,
      ),
    );
    await waitForThread(firstHarness.readModel, (thread) =>
      thread.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-replay-coalescer" && message.text === "first",
      ),
    );

    const replayedBufferedEvents = [
      withDaemonCursor(
        {
          type: "content.delta",
          eventId: asEventId("evt-replay-coalescer-buffered-a"),
          provider: ProviderDriverKind.make("codex"),
          createdAt: now,
          threadId,
          turnId,
          itemId,
          payload: {
            streamKind: "assistant_text",
            delta: " buffered",
          },
        },
        2_000,
      ),
      withDaemonCursor(
        {
          type: "content.delta",
          eventId: asEventId("evt-replay-coalescer-buffered-b"),
          provider: ProviderDriverKind.make("codex"),
          createdAt: now,
          threadId,
          turnId,
          itemId,
          payload: {
            streamKind: "assistant_text",
            delta: " more",
          },
        },
        2_001,
      ),
    ] as const;
    for (const event of replayedBufferedEvents) {
      firstHarness.emit(event);
    }
    await firstHarness.drain();

    const beforeRestart = (await firstHarness.readModel()).threads.find(
      (thread) => thread.id === threadId,
    );
    expect(
      beforeRestart?.messages.find(
        (message: ProviderRuntimeTestMessage) => message.id === "assistant:item-replay-coalescer",
      )?.text,
    ).toBe("first");
    expect(await firstHarness.readDurableProviderDaemonCursor()).toBe(2_000);

    // Graceful backend replacement forces the pending cursor (2,001) to disk,
    // but the two suffix deltas still exist only in the old process's
    // coalescer. The daemon overlap must replay them into the replacement even
    // though their cursors are at or below that durable checkpoint.
    await disposeCurrentHarness();
    const restartedHarness = await createHarness(harnessOptions);
    expect(await restartedHarness.readDurableProviderDaemonCursor()).toBe(2_001);

    for (const event of replayedBufferedEvents) {
      restartedHarness.emit(event);
    }
    restartedHarness.emit(
      withDaemonCursor(
        {
          type: "turn.completed",
          eventId: asEventId("evt-replay-coalescer-completed"),
          provider: ProviderDriverKind.make("codex"),
          createdAt: now,
          threadId,
          turnId,
          payload: { state: "completed" },
        },
        2_002,
      ),
    );

    const completedThread = await waitForThread(
      restartedHarness.readModel,
      (thread) =>
        thread.session?.status === "ready" &&
        thread.messages.some(
          (message: ProviderRuntimeTestMessage) =>
            message.id === "assistant:item-replay-coalescer" && !message.streaming,
        ),
    );
    const completedMessage = completedThread.messages.find(
      (message: ProviderRuntimeTestMessage) => message.id === "assistant:item-replay-coalescer",
    );
    expect(completedMessage?.text).toBe("first buffered more");
    expect(completedMessage?.streaming).toBe(false);
    expect(await restartedHarness.readDurableProviderDaemonCursor()).toBe(2_001);
  });

  it("never replaces a concurrently advanced daemon cursor with an older replay cursor", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    await harness.setDurableProviderDaemonCursor(5_000);

    harness.emit(
      attachProviderDaemonRuntimeEventCursor(
        {
          type: "task.started",
          eventId: asEventId("evt-stale-daemon-cursor"),
          provider: ProviderDriverKind.make("codex"),
          createdAt: now,
          threadId: asThreadId("thread-1"),
          turnId: asTurnId("turn-stale-daemon-cursor"),
          payload: {
            taskId: RuntimeTaskId.make("task-stale-daemon-cursor"),
            taskType: "plan",
          },
        },
        1_000,
      ),
    );

    await harness.drain();
    expect(await harness.readDurableProviderDaemonCursor()).toBe(5_000);

    harness.emit(
      attachProviderDaemonRuntimeEventCursor(
        {
          type: "task.started",
          eventId: asEventId("evt-new-daemon-cursor"),
          provider: ProviderDriverKind.make("codex"),
          createdAt: now,
          threadId: asThreadId("thread-1"),
          turnId: asTurnId("turn-new-daemon-cursor"),
          payload: {
            taskId: RuntimeTaskId.make("task-new-daemon-cursor"),
            taskType: "plan",
          },
        },
        6_000,
      ),
    );

    await harness.drain();
    expect(await harness.readDurableProviderDaemonCursor()).toBe(6_000);
  });

  it("maps turn started/completed events into thread session updates", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: now,
      turnId: asTurnId("turn-1"),
    });

    await waitForThread(
      harness.readModel,
      (thread) => thread.session?.status === "running" && thread.session?.activeTurnId === "turn-1",
    );

    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-turn-completed"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:00.000Z",
      turnId: asTurnId("turn-1"),
      payload: {
        state: "failed",
        errorMessage: "turn failed",
      },
    });

    const thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.session?.status === "error" &&
        entry.session?.activeTurnId === null &&
        entry.session?.lastError === "turn failed",
    );
    expect(thread.session?.status).toBe("error");
    expect(thread.session?.lastError).toBe("turn failed");
  });

  it("records an exact Gemini submission without completing the running turn", async () => {
    const harness = await createHarness();
    const threadId = asThreadId("thread-1");
    const turnId = asTurnId("gemini-steer-active-turn");
    const provider = ProviderDriverKind.make("gemini");
    const providerInstanceId = ProviderInstanceId.make("gemini-account");
    const subagentRuntimeId = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000023");
    const createdAt = "2026-01-01T00:00:01.000Z";
    const owner = { threadId, provider, providerInstanceId, subagentRuntimeId };
    harness.setProviderSession({
      ...owner,
      activeTurnId: turnId,
      status: "running",
      runtimeMode: "approval-required",
      createdAt,
      updatedAt: createdAt,
    });
    harness.emit({
      ...owner,
      type: "turn.started",
      eventId: asEventId("gemini-steer-start"),
      turnId,
      createdAt,
    });
    await waitForThread(harness.readModel, (thread) => thread.session?.activeTurnId === turnId);

    const event = {
      ...owner,
      type: "turn.steer.gemini-submitted",
      eventId: asEventId("gemini-steer-submission"),
      turnId,
      createdAt: "2026-01-01T00:00:02.000Z",
      payload: { messageId: MessageId.make("gemini-steer-exact-message"), intentSequence: 123 },
    } satisfies ProviderRuntimeEvent;
    harness.emit(event);
    harness.emit({
      ...event,
      eventId: asEventId("gemini-steer-submission-retired"),
      subagentRuntimeId: SubagentRuntimeId.make("00000000-0000-4000-8000-000000000024"),
    });
    harness.emit({
      ...event,
      eventId: asEventId("gemini-steer-submission-other-account"),
      providerInstanceId: ProviderInstanceId.make("gemini-other-account"),
    });
    harness.emit(event);
    await harness.drain();

    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    expect(thread?.session).toMatchObject({
      activeTurnId: turnId,
      status: "running",
      subagentRuntimeId,
    });
    expect(
      thread?.activities.filter(
        (activity) => activity.kind === GEMINI_STEER_SUBMISSION_ACTIVITY_KIND,
      ),
    ).toMatchObject([
      {
        id: event.eventId,
        turnId,
        payload: { provider, providerInstanceId, subagentRuntimeId, ...event.payload },
      },
    ]);
  });

  it("keeps observed Gemini team worker status independent of the root turn's status", async () => {
    const harness = await createHarness();
    const threadId = asThreadId("thread-1");
    const turnId = asTurnId("gemini-team-origin");
    const runtimeId = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000026");
    const providerInstanceId = ProviderInstanceId.make("gemini");
    const createdAt = "2026-01-01T00:00:01.000Z";
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("gemini-team-parent"),
        threadId,
        session: {
          threadId,
          providerName: "gemini",
          providerInstanceId,
          subagentRuntimeId: runtimeId,
          runtimeMode: "full-access",
          status: "running",
          activeTurnId: turnId,
          lastError: "Pending root confirmation",
          updatedAt: createdAt,
        },
        createdAt,
      }),
    );
    for (const status of ["idle", "unknown", "active"] as const) {
      const eventId = asEventId(`gemini-team-worker-${status}`);
      const observation = {
        type: "task.progress",
        eventId,
        threadId,
        turnId,
        provider: ProviderDriverKind.make("gemini"),
        providerInstanceId,
        subagentRuntimeId: runtimeId,
        createdAt: "2026-01-01T00:00:02.000Z",
        payload: {
          taskId: RuntimeTaskId.make("team-worker"),
          description: "Inspect tests",
          subagent: {
            threadId: "team-worker",
            runtimeId,
            status,
            source: "gemini-subagent-record",
          },
        },
      } satisfies ProviderRuntimeEvent;
      harness.emit(decodeProviderRuntimeEventJson(encodeProviderRuntimeEventJson(observation)));
      const thread = await waitForThread(harness.readModel, (entry) =>
        entry.activities.some((row) => row.id === eventId),
      );
      expect(thread.session).toMatchObject({
        activeTurnId: turnId,
        lastError: "Pending root confirmation",
        updatedAt: createdAt,
      });
      expect(thread.activities.find((row) => row.id === eventId)?.payload).toMatchObject({
        subagent: { threadId: "team-worker", runtimeId, status, source: "gemini-subagent-record" },
      });
    }
  });

  it("keeps an owned Gemini background reply in the transcript without replacing the active turn", async () => {
    const harness = await createHarness({ serverSettings: { enableAssistantStreaming: true } });
    const threadId = asThreadId("thread-1");
    const provider = ProviderDriverKind.make("gemini");
    const providerInstanceId = ProviderInstanceId.make("gemini");
    const subagentRuntimeId = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000021");
    const foreignRuntimeId = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000022");
    const oldTurnId = asTurnId("gemini-background-origin");
    const activeTurnId = asTurnId("gemini-background-interleaved-root");
    const createdAt = "2026-01-01T00:00:01.000Z";
    const replyAt = "2026-01-01T00:00:06.000Z";
    const owner = { threadId, provider, providerInstanceId, subagentRuntimeId };
    harness.setProviderSession({
      ...owner,
      status: "ready",
      runtimeMode: "approval-required",
      createdAt,
      updatedAt: createdAt,
    });

    harness.emit({
      ...owner,
      type: "turn.started",
      eventId: asEventId("gemini-background-origin-start"),
      turnId: oldTurnId,
      createdAt,
    });
    harness.emit({
      ...owner,
      type: "turn.completed",
      eventId: asEventId("gemini-background-origin-end"),
      turnId: oldTurnId,
      createdAt: "2026-01-01T00:00:02.000Z",
      payload: { state: "completed" },
    });
    harness.emit({
      ...owner,
      type: "turn.started",
      eventId: asEventId("gemini-background-new-turn"),
      turnId: activeTurnId,
      createdAt: "2026-01-01T00:00:03.000Z",
    });
    await waitForThread(
      harness.readModel,
      (thread) => thread.session?.activeTurnId === activeTurnId,
    );

    const writeBackgroundSnapshot = (
      eventId: string,
      text: string,
      runtimeId = subagentRuntimeId,
    ) =>
      harness.emit({
        ...owner,
        subagentRuntimeId: runtimeId,
        type: "item.updated",
        itemId: RuntimeItemId.make("gemini-background:reply-item"),
        eventId: asEventId(eventId),
        turnId: oldTurnId,
        // The adapter timestamps every snapshot of a reply at its first chunk.
        createdAt: replyAt,
        payload: {
          itemType: "assistant_message",
          detail: text,
          data: { geminiBackgroundReplyVersion: 1 },
        },
      });
    writeBackgroundSnapshot("gemini-background-first", "The previous job finished.");
    harness.emit({
      ...owner,
      type: "content.delta",
      eventId: asEventId("gemini-background-new-turn-output"),
      itemId: RuntimeItemId.make("gemini-background-current-assistant"),
      turnId: activeTurnId,
      createdAt: "2026-01-01T00:00:07.000Z",
      payload: { streamKind: "assistant_text", delta: "Current reply still streaming." },
    });
    writeBackgroundSnapshot(
      "gemini-background-second",
      "The previous job finished. Its report is ready.",
    );
    writeBackgroundSnapshot("gemini-background-retired", "Wrong runtime.", foreignRuntimeId);
    await harness.drain();

    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    expect(thread?.messages).toMatchObject([
      {
        role: "assistant",
        turnId: null,
        createdAt: replyAt,
        streaming: false,
        text: "The previous job finished. Its report is ready.",
      },
      {
        role: "assistant",
        turnId: activeTurnId,
        streaming: true,
        text: "Current reply still streaming.",
      },
    ]);
    expect(thread?.session).toMatchObject({ activeTurnId, status: "running", subagentRuntimeId });
    expect(thread?.latestTurn).toMatchObject({
      turnId: activeTurnId,
      assistantMessageId: thread?.messages[1]?.id,
    });
  });

  it.each([
    "transient",
    "remote-compaction",
    "output-limit",
    "permanent",
    "missing-marker",
    "missing-proof",
    "replaced-runtime",
    "active-native-root",
    "closed-native-context",
    "partial-fanout",
    "delayed-error",
    "category-disagreement",
    "proof-time-disagreement",
    "child-start",
    "child-progress",
    "child-completed",
    "child-failed",
  ] as const)("keeps root failure separate from native availability: %s", async (scenario) => {
    const harness = await createHarness();
    const threadId = asThreadId("thread-1");
    const turnId = asTurnId("failed-root-availability");
    const instanceId = ProviderInstanceId.make("codex");
    const runtimeId = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000021");
    const completedAt = "2026-01-01T00:00:02.000Z";
    const transient = scenario !== "permanent";
    const remoteCompactionCategory = classifyCodexTransientFailure({
      message:
        "Error running remote compact task: stream disconnected before completion: An error occurred while processing your request. You can retry your request, or contact us through our help center at help.openai.com if the error persists. Please include the request ID eb45b1d3-36e9-4f02-a321-8ea87f01185c in your message.",
      codexErrorInfo: "other",
    });
    if (scenario === "remote-compaction") expect(remoteCompactionCategory).toBe("server");
    const recoveryCategory =
      scenario === "output-limit"
        ? classifyCodexTransientFailure({
            message: "Incomplete response returned, reason: max_output_tokens",
            codexErrorInfo: "other",
            additionalDetails: null,
            misalignment: null,
          })
        : scenario === "remote-compaction"
          ? remoteCompactionCategory
          : ("server" as const);
    if (scenario === "output-limit") expect(recoveryCategory).toBe("response-limit");
    const session: ProviderSession = {
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: instanceId,
      subagentRuntimeId: runtimeId,
      threadId,
      status: "ready",
      runtimeMode: "approval-required",
      createdAt: "2026-01-01T00:00:01.000Z",
      updatedAt: completedAt,
      lastError: "Root response failed",
      codexRootTurnFailure: {
        turnId,
        providerThreadId: "private-native-conversation",
        observedAt:
          scenario === "proof-time-disagreement" ? "2026-01-01T00:00:01.999Z" : completedAt,
        ...(transient && scenario !== "category-disagreement"
          ? { category: recoveryCategory! }
          : {}),
      },
    };
    harness.setProviderSession(session);
    harness.emit({
      type: "turn.started",
      eventId: asEventId("failed-root-availability-start"),
      provider: session.provider,
      providerInstanceId: instanceId,
      subagentRuntimeId: runtimeId,
      threadId,
      turnId,
      createdAt: session.createdAt,
    });
    await harness.drain();
    if (scenario === "partial-fanout") {
      // Simulate a crash after the ordinary terminal command but before its
      // availability fanout. Replayed terminal data must not complete/reopen
      // the failed root, yet may finish this exact two-phase transition.
      const current = (await harness.readModel()).threads[0]!.session!;
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("partial-failed-root"),
          threadId,
          session: {
            ...current,
            status: "error",
            activeTurnId: null,
            lastError: "Root response failed",
            updatedAt: completedAt,
          },
          createdAt: completedAt,
        }),
      );
    }
    if (scenario === "missing-proof") {
      const { codexRootTurnFailure: _proof, ...withoutProof } = session;
      harness.setProviderSession(withoutProof);
    } else if (scenario === "replaced-runtime") {
      harness.setProviderSession({
        ...session,
        subagentRuntimeId: SubagentRuntimeId.make("00000000-0000-4000-8000-000000000022"),
      });
    } else if (scenario === "active-native-root") {
      harness.setProviderSession({
        ...session,
        status: "running",
        activeTurnId: asTurnId("new-root"),
      });
    } else if (scenario === "closed-native-context") {
      harness.setProviderSession({ ...session, status: "closed" });
    }
    harness.emit({
      type: "turn.completed",
      eventId: asEventId("failed-root-availability-completion"),
      provider: session.provider,
      providerInstanceId: instanceId,
      subagentRuntimeId: runtimeId,
      threadId,
      turnId,
      createdAt: completedAt,
      payload: {
        state: "failed",
        errorMessage: "Root response failed",
        ...(scenario === "missing-marker" ? {} : { nativeContextAvailable: true as const }),
        ...(transient
          ? {
              codexTransientFailure: recoveryCategory!,
            }
          : {}),
      },
    });
    await harness.drain();
    if (
      scenario === "child-start" ||
      scenario === "child-progress" ||
      scenario === "child-completed" ||
      scenario === "child-failed"
    ) {
      const childAt = "2026-01-01T00:00:04.000Z";
      const identity = {
        provider: session.provider,
        providerInstanceId: instanceId,
        subagentRuntimeId: runtimeId,
        threadId,
        turnId,
        createdAt: childAt,
      };
      const subagent = { threadId: "surviving-child", runtimeId, status: "active" as const };
      harness.emit(
        scenario === "child-start"
          ? {
              ...identity,
              type: "task.started",
              eventId: asEventId("surviving-child-start"),
              payload: { taskId: RuntimeTaskId.make("surviving-child"), subagent },
            }
          : scenario === "child-progress"
            ? {
                ...identity,
                type: "task.progress",
                eventId: asEventId("surviving-child-progress"),
                payload: {
                  taskId: RuntimeTaskId.make("surviving-child"),
                  subagent,
                  summary: "Still working",
                },
              }
            : {
                ...identity,
                type: "task.completed",
                eventId: asEventId(`surviving-child-${scenario.slice(6)}`),
                payload: {
                  taskId: RuntimeTaskId.make("surviving-child"),
                  status: scenario === "child-failed" ? "failed" : "completed",
                  subagent: {
                    ...subagent,
                    status: scenario === "child-failed" ? "failed" : "completed",
                  },
                  ...(scenario === "child-failed" ? { summary: "Child capacity failure" } : {}),
                },
              },
      );
      await harness.drain();
      expect(
        (await harness.readModel()).threads[0]!.activities.find(
          (entry) => entry.id === `surviving-child-${scenario.slice(6)}`,
        )?.createdAt,
      ).toBe(childAt);
      if (scenario === "child-failed") {
        // The adapter retains the terminal error in this child task instead of
        // adding an unscoped warning that could re-date the failed parent.
        expect(
          (await harness.readModel()).threads[0]!.activities.find(
            (entry) => entry.id === "surviving-child-failed",
          )?.payload,
        ).toMatchObject({
          taskId: "surviving-child",
          status: "failed",
          detail: "Child capacity failure",
          subagent: { status: "failed" },
        });
      }
      if (scenario === "child-progress") {
        // A child's typed reconnect warning is grouped under its failed root,
        // just like its progress. Neither bookkeeping edge can mutate the
        // root's frozen failure proof or stop its independently active child.
        harness.emit({
          ...identity,
          type: "runtime.warning",
          eventId: asEventId("surviving-child-native-retry"),
          diagnostic: makeProviderDiagnostic({
            observedAt: childAt,
            source: "codex.app-server.notification",
            method: "codex.subagent/error",
            status: "retry",
            subject: { kind: "subagent", id: "surviving-child", label: "Surviving worker" },
            observedRetryCount: 12,
            countLimited: true,
            payload: { error: { message: "Private reconnect detail" } },
          }),
          payload: {
            message: "Provider reconnecting",
            detail: { willRetry: true },
            nativeRetry: { observedCount: 12, timing: "unknown" },
          },
        });
        await harness.drain();
        const retryActivity = (await harness.readModel()).threads[0]!.activities.find(
          (entry) => entry.id === "surviving-child-native-retry",
        );
        expect(retryActivity?.payload).toEqual({
          message: "Provider reconnecting",
          detail: { willRetry: true },
          retrying: true,
          nativeRetry: { observedCount: 12, timing: "unknown" },
          providerDiagnostic: {
            version: 1,
            status: "retry",
            subject: { kind: "subagent", id: "surviving-child", label: "Surviving worker" },
            observedRetryCount: 12,
            countLimited: true,
          },
        });
        expect(retryActivity?.createdAt).toBe(childAt);
      }
      expect(
        await Effect.runPromise(harness.sql<{ completedAt: string }>`
        SELECT completed_at AS "completedAt" FROM projection_turns
        WHERE thread_id = ${threadId} AND turn_id = ${turnId}
      `),
      ).toEqual([{ completedAt }]);
    }
    if (scenario === "delayed-error") {
      harness.emit({
        type: "runtime.error",
        eventId: asEventId("failed-root-delayed-error"),
        provider: session.provider,
        providerInstanceId: instanceId,
        subagentRuntimeId: runtimeId,
        threadId,
        turnId,
        createdAt: "2026-01-01T00:00:03.000Z",
        payload: { message: "Delayed root diagnostic" },
      });
      await harness.drain();
      expect(
        await Effect.runPromise(harness.sql<{ completedAt: string }>`
        SELECT completed_at AS "completedAt" FROM projection_turns
        WHERE thread_id = ${threadId} AND turn_id = ${turnId}
      `),
      ).toEqual([{ completedAt }]);
    }
    const thread = (await harness.readModel()).threads[0]!;
    const available =
      scenario === "transient" ||
      scenario === "remote-compaction" ||
      scenario === "output-limit" ||
      scenario === "permanent" ||
      scenario === "partial-fanout" ||
      scenario === "delayed-error" ||
      scenario === "category-disagreement" ||
      scenario === "child-start" ||
      scenario === "child-progress" ||
      scenario === "child-completed" ||
      scenario === "child-failed";
    expect(thread.session).toMatchObject({
      status: available ? "ready" : "error",
      activeTurnId: null,
      lastError: "Root response failed",
      subagentRuntimeId: runtimeId,
    });
    expect(thread.latestTurn).toMatchObject({ turnId, state: "error", completedAt });
    const markers = thread.activities.filter(
      (entry) =>
        (entry.payload as { recovery?: unknown } | undefined)?.recovery ===
        "codex-transient-root-failed",
    );
    expect(markers).toHaveLength(
      available && transient && scenario !== "category-disagreement" ? 1 : 0,
    );
    if (markers[0]) {
      expect(markers[0].payload).toEqual({
        recovery: "codex-transient-root-failed",
        providerInstanceId: instanceId,
        subagentRuntimeId: runtimeId,
        sessionUpdatedAt: completedAt,
      });
      expect(JSON.stringify(markers[0].payload)).not.toContain("private-native-conversation");
    }
  });

  it.each(["stopped", "new-turn", "new-runtime"] as const)(
    "failed-root availability CAS cannot overwrite %s",
    async (replacement) => {
      const reached = Effect.runSync(Deferred.make<void>());
      const release = Effect.runSync(Deferred.make<void>());
      const harness = await createHarness({
        dispatchGate: (command, dispatch) =>
          command.type === "thread.session.set" &&
          String(command.commandId).endsWith(":failed-root-context-available")
            ? Deferred.succeed(reached, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(dispatch(command)),
              )
            : dispatch(command),
      });
      const threadId = asThreadId("thread-1");
      const turnId = asTurnId("failed-root-race");
      const instanceId = ProviderInstanceId.make("codex");
      const runtimeId = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000031");
      harness.setProviderSession({
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: instanceId,
        subagentRuntimeId: runtimeId,
        threadId,
        status: "ready",
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:01.000Z",
        updatedAt: "2026-01-01T00:00:02.000Z",
        codexRootTurnFailure: {
          turnId,
          providerThreadId: "native-root",
          observedAt: "2026-01-01T00:00:02.000Z",
          category: "transport",
        },
      });
      harness.emit({
        type: "turn.started",
        eventId: asEventId("failed-root-race-start"),
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: instanceId,
        subagentRuntimeId: runtimeId,
        threadId,
        turnId,
        createdAt: "2026-01-01T00:00:01.000Z",
      });
      await harness.drain();
      harness.emit({
        type: "turn.completed",
        eventId: asEventId("failed-root-race-completed"),
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: instanceId,
        subagentRuntimeId: runtimeId,
        threadId,
        turnId,
        createdAt: "2026-01-01T00:00:02.000Z",
        payload: {
          state: "failed",
          errorMessage: "Root failed",
          nativeContextAvailable: true,
          codexTransientFailure: "transport",
        },
      });
      await Effect.runPromise(Deferred.await(reached));
      const failed = (await harness.readModel()).threads[0]!.session!;
      const next = {
        ...failed,
        status: replacement === "stopped" ? ("stopped" as const) : ("running" as const),
        activeTurnId: replacement === "new-turn" ? asTurnId("new-root") : null,
        subagentRuntimeId:
          replacement === "new-runtime"
            ? SubagentRuntimeId.make("00000000-0000-4000-8000-000000000032")
            : runtimeId,
        updatedAt: "2026-01-01T00:00:03.000Z",
      };
      try {
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("competing-failed-root-lifecycle"),
            threadId,
            session: next,
            createdAt: next.updatedAt,
          }),
        );
      } finally {
        await Effect.runPromise(Deferred.succeed(release, undefined));
      }
      await harness.drain();
      const thread = (await harness.readModel()).threads[0]!;
      expect(thread.session).toMatchObject(next);
      expect(
        thread.activities.some(
          (entry) =>
            (entry.payload as { recovery?: unknown } | undefined)?.recovery ===
            "codex-transient-root-failed",
        ),
      ).toBe(false);
    },
  );

  it("keeps an active Codex goal non-idle across provider-owned continuation turns", async () => {
    const harness = await createHarness();
    const startedAt = "2026-01-01T00:00:01.000Z";
    const completedAt = "2026-01-01T00:00:02.000Z";
    const goalCompletedAt = "2026-01-01T00:00:03.000Z";

    harness.emit({
      type: "thread.goal.updated",
      eventId: asEventId("evt-goal-active"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: startedAt,
      payload: {
        goal: {
          threadId: asThreadId("thread-1"),
          objective: "Finish the proof",
          status: "active",
          tokenBudget: null,
          tokensUsed: 0,
          timeUsedSeconds: 0,
          createdAt: startedAt,
          updatedAt: startedAt,
        },
      },
    });

    await waitForThread(
      harness.readModel,
      (thread) => thread.goal?.status === "active" && thread.session?.status === "starting",
    );

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-goal-turn-started"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: startedAt,
      turnId: asTurnId("goal-turn-1"),
    });

    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" && thread.session.activeTurnId === "goal-turn-1",
    );

    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-goal-turn-completed"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: completedAt,
      turnId: asTurnId("goal-turn-1"),
      payload: { state: "completed" },
    });

    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.goal?.status === "active" &&
        thread.session?.status === "starting" &&
        thread.session.activeTurnId === null,
    );

    harness.emit({
      type: "thread.goal.updated",
      eventId: asEventId("evt-goal-complete"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: goalCompletedAt,
      payload: {
        goal: {
          threadId: asThreadId("thread-1"),
          objective: "Finish the proof",
          status: "complete",
          tokenBudget: null,
          tokensUsed: 512,
          timeUsedSeconds: 2,
          createdAt: startedAt,
          updatedAt: goalCompletedAt,
        },
      },
    });

    const thread = await waitForThread(
      harness.readModel,
      (entry) => entry.goal?.status === "complete" && entry.session?.status === "ready",
    );
    expect(thread.goal).toMatchObject({
      objective: "Finish the proof",
      status: "complete",
      tokensUsed: 512,
      timeUsedSeconds: 2,
    });
  });

  it("does not revive a superseded goal when provider replay resumes midway through fanout", async () => {
    const harness = await createHarness();
    const threadId = asThreadId("thread-1");
    const staleEventId = asEventId("evt-stale-active-goal-replay");
    const goalCreatedAt = "2026-01-01T00:00:01.000Z";
    const blockedAt = "2026-01-01T00:00:03.000Z";

    // Model the exact crash boundary: the first goal-sync command from an old
    // provider event committed, a newer provider event blocked the goal, but
    // the old event's separate session-state command never committed.
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.goal.sync",
        commandId: CommandId.make(`provider:codex:${threadId}:${staleEventId}:thread-goal-sync`),
        threadId,
        goal: {
          threadId,
          objective: "Run until the proof is complete",
          status: "active",
          tokenBudget: null,
          tokensUsed: 10,
          timeUsedSeconds: 1,
          createdAt: goalCreatedAt,
          updatedAt: goalCreatedAt,
        },
        createdAt: goalCreatedAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.goal.sync",
        commandId: CommandId.make("cmd-block-goal-after-partial-runtime-fanout"),
        threadId,
        goal: {
          threadId,
          objective: "Run until the proof is complete",
          status: "blocked",
          tokenBudget: null,
          tokensUsed: 20,
          timeUsedSeconds: 2,
          createdAt: goalCreatedAt,
          updatedAt: blockedAt,
        },
        createdAt: blockedAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-ready-after-goal-blocked"),
        threadId,
        session: {
          threadId,
          status: "ready",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: blockedAt,
        },
        createdAt: blockedAt,
      }),
    );
    await waitForThread(
      harness.readModel,
      (entry) => entry.goal?.status === "blocked" && entry.session?.status === "ready",
    );

    harness.emit({
      type: "thread.goal.updated",
      eventId: staleEventId,
      provider: ProviderDriverKind.make("codex"),
      threadId,
      createdAt: goalCreatedAt,
      payload: {
        goal: {
          threadId,
          objective: "Run until the proof is complete",
          status: "active",
          tokenBudget: null,
          tokensUsed: 10,
          timeUsedSeconds: 1,
          createdAt: goalCreatedAt,
          updatedAt: goalCreatedAt,
        },
      },
    });
    await harness.drain();

    const thread = await waitForThread(
      harness.readModel,
      (entry) => entry.goal?.status === "blocked" && entry.session?.status === "ready",
    );
    expect(thread.goal?.updatedAt).toBe(blockedAt);
    expect(thread.session?.updatedAt).toBe(blockedAt);
  });

  it("keeps an interrupted Codex goal terminal despite delayed active-goal accounting", async () => {
    const harness = await createHarness();
    const goalCreatedAt = "2026-01-01T00:00:01.000Z";
    const interruptedAt = "2026-01-01T00:00:03.000Z";
    const threadId = asThreadId("thread-1");
    const turnId = asTurnId("goal-turn-interrupted");

    harness.emit({
      type: "thread.goal.updated",
      eventId: asEventId("evt-interrupted-goal-active"),
      provider: ProviderDriverKind.make("codex"),
      threadId,
      createdAt: goalCreatedAt,
      payload: {
        goal: {
          threadId,
          objective: "Continue until stopped",
          status: "active",
          tokenBudget: null,
          tokensUsed: 0,
          timeUsedSeconds: 0,
          createdAt: goalCreatedAt,
          updatedAt: goalCreatedAt,
        },
      },
    });
    await waitForThread(
      harness.readModel,
      (thread) => thread.goal?.status === "active" && thread.session?.status === "starting",
    );

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-interrupted-goal-turn-started"),
      provider: ProviderDriverKind.make("codex"),
      threadId,
      createdAt: "2026-01-01T00:00:02.000Z",
      turnId,
    });
    await waitForThread(
      harness.readModel,
      (thread) => thread.session?.status === "running" && thread.session.activeTurnId === turnId,
    );

    harness.emit({
      type: "thread.state.changed",
      eventId: asEventId("evt-interrupted-goal-thread-idle"),
      provider: ProviderDriverKind.make("codex"),
      threadId,
      createdAt: interruptedAt,
      payload: { state: "idle" },
    });
    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-interrupted-goal-turn-completed"),
      provider: ProviderDriverKind.make("codex"),
      threadId,
      createdAt: interruptedAt,
      turnId,
      payload: { state: "interrupted" },
    });

    await waitForThread(
      harness.readModel,
      (thread) => thread.session?.status === "interrupted" && thread.session.activeTurnId === null,
    );

    // Codex can emit one final active goal snapshot carrying usage accounting
    // after turn/completed. It must not reopen the explicitly stopped turn.
    harness.emit({
      type: "thread.goal.updated",
      eventId: asEventId("evt-interrupted-goal-late-accounting"),
      provider: ProviderDriverKind.make("codex"),
      threadId,
      createdAt: "2026-01-01T00:00:03.001Z",
      payload: {
        goal: {
          threadId,
          objective: "Continue until stopped",
          status: "active",
          tokenBudget: null,
          tokensUsed: 1_024,
          timeUsedSeconds: 2,
          createdAt: goalCreatedAt,
          updatedAt: interruptedAt,
        },
      },
    });

    const thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.goal?.tokensUsed === 1_024 &&
        entry.session?.status === "interrupted" &&
        entry.session.activeTurnId === null,
    );
    expect(thread.goal?.status).toBe("active");
    expect(thread.session?.status).toBe("interrupted");

    harness.emit({
      type: "thread.state.changed",
      eventId: asEventId("evt-interrupted-goal-late-idle"),
      provider: ProviderDriverKind.make("codex"),
      threadId,
      createdAt: "2026-01-01T00:00:03.002Z",
      payload: { state: "idle" },
    });
    const afterLateIdle = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.session?.status === "interrupted" &&
        entry.session.activeTurnId === null &&
        entry.session.updatedAt === "2026-01-01T00:00:03.002Z",
    );
    expect(afterLateIdle.session?.status).toBe("interrupted");
  });

  it("publishes provider turn ingestion quiescence after processing turn completion", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const turnId = asTurnId("turn-ingestion-quiesced");
    const awaitingReceipt = runtime!.runPromise(
      harness.receiptBus.awaitTurnIngestionQuiesced({
        threadId: asThreadId("thread-1"),
        turnId,
        provider: ProviderDriverKind.make("codex"),
      }),
    );

    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-turn-completed-ingestion-quiesced"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: now,
      turnId,
      payload: { state: "completed" },
    });

    const receipt = await awaitingReceipt;
    expect(receipt.sourceEventId).toBe("evt-turn-completed-ingestion-quiesced");

    const thread = await waitForThread(
      harness.readModel,
      (entry) => entry.session?.status === "ready" && entry.session.activeTurnId === null,
    );
    expect(thread.session?.status).toBe("ready");
  });

  it("does not write redundant session heartbeats for active content deltas", async () => {
    const harness = await createHarness({ serverSettings: { enableAssistantStreaming: true } });
    const startedAt = "2026-01-01T00:00:00.000Z";
    const deltaAt = "2026-01-01T00:00:01.000Z";
    const turnId = asTurnId("turn-no-token-heartbeat");

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-no-token-heartbeat-started"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: startedAt,
      turnId,
    });
    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" &&
        thread.session?.activeTurnId === "turn-no-token-heartbeat",
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-no-token-heartbeat-delta"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: deltaAt,
      threadId: asThreadId("thread-1"),
      turnId,
      itemId: asItemId("item-no-token-heartbeat"),
      payload: {
        streamKind: "assistant_text",
        delta: "visible",
      },
    });
    await harness.drain();

    const thread = (await harness.readModel()).threads.find((entry) => entry.id === "thread-1");
    expect(thread?.session?.updatedAt).toBe(startedAt);
    expect(
      thread?.messages.find(
        (message: ProviderRuntimeTestMessage) => message.id === "assistant:item-no-token-heartbeat",
      )?.text,
    ).toBe("visible");
  });

  it("does not reopen a completed turn when replayed content arrives late", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const turnId = asTurnId("turn-late-replay");

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-late-replay-turn-started"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: now,
      turnId,
    });

    await waitForThread(
      harness.readModel,
      (thread) => thread.session?.status === "running" && thread.session?.activeTurnId === turnId,
    );

    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-late-replay-turn-completed"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:01.000Z",
      turnId,
      payload: {
        state: "completed",
      },
    });

    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "ready" &&
        thread.session?.activeTurnId === null &&
        thread.latestTurn?.state === "completed",
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-late-replay-delta"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:02.000Z",
      threadId: asThreadId("thread-1"),
      turnId,
      itemId: asItemId("item-late-replay"),
      payload: {
        streamKind: "assistant_text",
        delta: "late replay text",
      },
    });

    await harness.drain();
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === asThreadId("thread-1"));

    expect(thread?.session?.status).toBe("ready");
    expect(thread?.session?.activeTurnId).toBeNull();
    expect(thread?.latestTurn?.state).toBe("completed");
    expect(
      thread?.messages.some(
        (message: ProviderRuntimeTestMessage) => message.id === "assistant:item-late-replay",
      ),
    ).toBe(true);
  });

  it("reopens a falsely orphaned turn when live provider work proves continued ownership", async () => {
    const harness = await createHarness();
    const threadId = asThreadId("thread-1");
    const turnId = asTurnId("turn-live-after-false-orphan-repair");

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-false-orphan-turn-started"),
      provider: ProviderDriverKind.make("codex"),
      threadId,
      createdAt: "2026-01-01T00:00:01.000Z",
      turnId,
    });
    await waitForThread(
      harness.readModel,
      (thread) => thread.session?.status === "running" && thread.session.activeTurnId === turnId,
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("server:test:false-orphan-runtime-terminal"),
        threadId,
        session: {
          threadId,
          status: "interrupted",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: "Incorrect orphan repair",
          updatedAt: "2026-01-01T00:00:02.000Z",
        },
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );
    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "interrupted" &&
        thread.session.activeTurnId === null &&
        thread.latestTurn?.state === "interrupted",
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make("server:test:false-orphan-runtime-marker"),
        threadId,
        activity: {
          id: EventId.make("activity-false-orphan-runtime-marker"),
          tone: "error",
          kind: "runtime.warning",
          summary: "Provider turn interrupted by restart",
          payload: {
            message: "Provider turn interrupted by restart",
            detail: "Incorrect orphan repair",
            recovery: "orphaned-active-turn",
          },
          turnId,
          createdAt: "2026-01-01T00:00:02.000Z",
        },
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );
    harness.setProviderSession({
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      status: "running",
      runtimeMode: "approval-required",
      threadId,
      activeTurnId: turnId,
      createdAt: "2026-01-01T00:00:01.000Z",
      updatedAt: "2026-01-01T00:00:03.000Z",
    });

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-live-work-after-false-orphan"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:03.000Z",
      threadId,
      turnId,
      itemId: asItemId("item-live-after-false-orphan"),
      payload: {
        streamKind: "assistant_text",
        delta: "provider work remained live",
      },
    });

    const recovered = await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" &&
        thread.session.activeTurnId === turnId &&
        thread.latestTurn?.state === "running" &&
        thread.latestTurn.completedAt === null,
    );
    expect(recovered.session?.lastError).toBeNull();
    expect(recovered.latestTurn?.completedAt).toBeNull();
  });

  it("does not reopen an explicitly stopped turn when late live work arrives", async () => {
    const harness = await createHarness();
    const threadId = asThreadId("thread-1");
    const turnId = asTurnId("turn-explicit-stop-barrier");

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-explicit-stop-turn-started"),
      provider: ProviderDriverKind.make("codex"),
      threadId,
      createdAt: "2026-01-01T00:00:01.000Z",
      turnId,
    });
    await waitForThread(
      harness.readModel,
      (thread) => thread.session?.status === "running" && thread.session.activeTurnId === turnId,
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.interrupt",
        commandId: CommandId.make("cmd-explicit-stop-barrier"),
        threadId,
        turnId,
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );
    harness.setProviderSession({
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      status: "running",
      runtimeMode: "approval-required",
      threadId,
      activeTurnId: turnId,
      createdAt: "2026-01-01T00:00:01.000Z",
      updatedAt: "2026-01-01T00:00:03.000Z",
    });

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-work-after-explicit-stop"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:03.000Z",
      threadId,
      turnId,
      itemId: asItemId("item-work-after-explicit-stop"),
      payload: {
        streamKind: "assistant_text",
        delta: "late provider work",
      },
    });
    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-aggregate-after-explicit-stop"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:04.000Z",
      threadId,
      turnId,
      raw: {
        source: "codex.app-server.notification",
        method: "codex.aggregateTurn/reopened",
        payload: {},
      },
      payload: {},
    });
    await harness.drain();

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === threadId);
    expect(thread?.session?.status).toBe("interrupted");
    expect(thread?.session?.activeTurnId).toBeNull();
    expect(thread?.latestTurn?.state).toBe("interrupted");
  });

  it("reopens the same terminal turn only for explicit live Codex aggregate continuation", async () => {
    const harness = await createHarness();
    const turnId = asTurnId("turn-live-aggregate-continuation");

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-live-aggregate-started"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-07-14T00:00:00.000Z",
      turnId,
      payload: {},
    });
    await waitForThread(
      harness.readModel,
      (thread) => thread.session?.status === "running" && thread.session.activeTurnId === turnId,
    );

    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-live-aggregate-root-completed"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-07-14T00:00:01.000Z",
      turnId,
      payload: { state: "completed" },
    });
    await waitForThread(
      harness.readModel,
      (thread) => thread.session?.status === "ready" && thread.latestTurn?.state === "completed",
    );

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-live-aggregate-reopened"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-07-14T00:00:02.000Z",
      turnId,
      raw: {
        source: "codex.app-server.notification",
        method: "codex.aggregateTurn/reopened",
        payload: {},
      },
      payload: {},
    });

    const recovered = await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" &&
        thread.session.activeTurnId === turnId &&
        thread.latestTurn?.state === "running" &&
        thread.latestTurn.completedAt === null,
    );
    expect(recovered.latestTurn?.completedAt).toBeNull();
  });

  it.each(["failed", "interrupted", "cancelled"] as const)(
    "does not reopen a Codex root with %s outcome from a replayed aggregate continuation marker",
    async (terminalState) => {
      const harness = await createHarness();
      const threadId = asThreadId("thread-1");
      const turnId = asTurnId(`turn-terminal-aggregate-${terminalState}`);
      const completedAt = "2026-07-14T00:00:01.000Z";
      harness.emit({
        type: "turn.started",
        eventId: asEventId(`evt-terminal-aggregate-start-${terminalState}`),
        provider: ProviderDriverKind.make("codex"),
        threadId,
        turnId,
        createdAt: "2026-07-14T00:00:00.000Z",
        payload: {},
      });
      await waitForThread(harness.readModel, (thread) => thread.session?.activeTurnId === turnId);
      harness.emit({
        type: "turn.completed",
        eventId: asEventId(`evt-terminal-aggregate-end-${terminalState}`),
        provider: ProviderDriverKind.make("codex"),
        threadId,
        turnId,
        createdAt: completedAt,
        payload: {
          state: terminalState,
          ...(terminalState === "failed" ? { errorMessage: "Provider capacity unavailable." } : {}),
        },
      });
      const before = await waitForThread(
        harness.readModel,
        (thread) =>
          thread.latestTurn?.state === (terminalState === "failed" ? "error" : "interrupted") &&
          thread.session?.activeTurnId === null,
      );
      // Older runtimes incorrectly retained root liveness while children kept
      // working. Neither that stale inventory nor its journal marker proves a
      // failed/cancelled root resumed; a separately validated orphan repair is
      // the only permitted interrupted-turn exception.
      harness.setProviderSession({
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        status: "running",
        runtimeMode: "approval-required",
        threadId,
        activeTurnId: turnId,
        createdAt: "2026-07-14T00:00:00.000Z",
        updatedAt: "2026-07-14T00:00:02.000Z",
      });
      const replay = {
        type: "turn.started" as const,
        eventId: asEventId(`evt-terminal-aggregate-replay-${terminalState}`),
        provider: ProviderDriverKind.make("codex"),
        threadId,
        turnId,
        createdAt: "2026-07-14T00:00:02.000Z",
        raw: {
          source: "codex.app-server.notification",
          method: "codex.aggregateTurn/reopened",
          payload: {},
        },
        payload: {},
      };
      harness.emit(replay);
      harness.emit(replay);
      await harness.drain();
      const afterReplay = (await harness.readModel()).threads.find(
        (thread) => thread.id === threadId,
      );
      expect(afterReplay?.session).toEqual(before.session);
      expect(afterReplay?.latestTurn).toEqual(before.latestTurn);

      const childProgressId = asEventId(`evt-terminal-child-progress-${terminalState}`);
      harness.emit({
        type: "task.progress",
        eventId: childProgressId,
        provider: ProviderDriverKind.make("codex"),
        threadId,
        turnId,
        createdAt: "2026-07-14T00:00:03.000Z",
        payload: {
          taskId: `child-after-terminal-${terminalState}`,
          description: "An independently running child is still producing work.",
        },
      });
      await harness.drain();
      const after = (await harness.readModel()).threads.find((thread) => thread.id === threadId);
      expect(after?.session).toEqual(before.session);
      expect(after?.latestTurn).toMatchObject({
        turnId,
        state: before.latestTurn?.state,
      });
      // Child observability is preserved without granting root input-loop
      // liveness, even when an older runtime still lists that root as active.
      expect(after?.activities.some((activity) => activity.id === childProgressId)).toBe(true);
    },
  );

  it("does not let an older aggregate continuation replace a newer Codex turn", async () => {
    const harness = await createHarness();
    const threadId = asThreadId("thread-1");
    const oldTurnId = asTurnId("turn-old-successful-aggregate");
    const newTurnId = asTurnId("turn-new-provider-work");
    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-old-aggregate-start"),
      provider: ProviderDriverKind.make("codex"),
      threadId,
      turnId: oldTurnId,
      createdAt: "2026-07-14T00:00:00.000Z",
      payload: {},
    });
    await waitForThread(harness.readModel, (thread) => thread.session?.activeTurnId === oldTurnId);
    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-old-aggregate-end"),
      provider: ProviderDriverKind.make("codex"),
      threadId,
      turnId: oldTurnId,
      createdAt: "2026-07-14T00:00:01.000Z",
      payload: { state: "completed" },
    });
    await waitForThread(harness.readModel, (thread) => thread.latestTurn?.state === "completed");
    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-new-work-start"),
      provider: ProviderDriverKind.make("codex"),
      threadId,
      turnId: newTurnId,
      createdAt: "2026-07-14T00:00:02.000Z",
      payload: {},
    });
    const before = await waitForThread(
      harness.readModel,
      (thread) => thread.session?.activeTurnId === newTurnId,
    );
    harness.setProviderSession({
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      status: "running",
      runtimeMode: "approval-required",
      threadId,
      activeTurnId: oldTurnId,
      createdAt: "2026-07-14T00:00:00.000Z",
      updatedAt: "2026-07-14T00:00:03.000Z",
    });
    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-old-aggregate-reopened"),
      provider: ProviderDriverKind.make("codex"),
      threadId,
      turnId: oldTurnId,
      createdAt: "2026-07-14T00:00:03.000Z",
      raw: {
        source: "codex.app-server.notification",
        method: "codex.aggregateTurn/reopened",
        payload: {},
      },
      payload: {},
    });
    await harness.drain();
    const after = (await harness.readModel()).threads.find((thread) => thread.id === threadId);
    expect(after?.session).toEqual(before.session);
    expect(after?.latestTurn).toEqual(before.latestTurn);
  });

  it("preserves a newer pending start and its input binding when an older aggregate reopens", async () => {
    const harness = await createHarness();
    const threadId = asThreadId("thread-1");
    const oldTurnId = asTurnId("turn-old-aggregate-with-plan");
    const newTurnId = asTurnId("turn-new-pending-plan-implementation");
    const messageId = asMessageId("msg-new-pending-plan-implementation");
    const requestedAt = "2026-07-14T00:00:02.000Z";
    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-old-pending-aggregate-start"),
      provider: ProviderDriverKind.make("codex"),
      threadId,
      turnId: oldTurnId,
      createdAt: "2026-07-14T00:00:00.000Z",
      payload: {},
    });
    harness.emit({
      type: "turn.proposed.completed",
      eventId: asEventId("evt-old-pending-aggregate-plan"),
      provider: ProviderDriverKind.make("codex"),
      threadId,
      turnId: oldTurnId,
      createdAt: "2026-07-14T00:00:01.000Z",
      payload: { planMarkdown: "# Implement the next step" },
    });
    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-old-pending-aggregate-end"),
      provider: ProviderDriverKind.make("codex"),
      threadId,
      turnId: oldTurnId,
      createdAt: "2026-07-14T00:00:01.000Z",
      payload: { state: "completed" },
    });
    const completed = await waitForThread(
      harness.readModel,
      (thread) => thread.latestTurn?.state === "completed" && thread.proposedPlans.length === 1,
    );
    const sourcePlan = completed.proposedPlans[0]!;
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-new-pending-plan-implementation"),
        threadId,
        message: { messageId, role: "user", text: "Implement the plan.", attachments: [] },
        sourceProposedPlan: { threadId, planId: sourcePlan.id },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: requestedAt,
      }),
    );
    const before = await waitForThread(
      harness.readModel,
      (thread) => thread.session?.status === "starting" && thread.session.activeTurnId === null,
    );
    const expectedBinding = {
      messageId,
      sourceProposedPlanThreadId: threadId,
      sourceProposedPlanId: sourcePlan.id,
      requestedAt,
    };
    expect(await harness.readTurnStartBinding(threadId, null)).toEqual(expectedBinding);

    // The latest concrete turn is still A while B only has a durable intent.
    // A delayed aggregate marker must not consume B's pending SQL row or mark
    // B's source plan implemented before B's real provider turn starts.
    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-old-aggregate-during-pending-start"),
      provider: ProviderDriverKind.make("codex"),
      threadId,
      turnId: oldTurnId,
      createdAt: "2026-07-14T00:00:03.000Z",
      raw: {
        source: "codex.app-server.notification",
        method: "codex.aggregateTurn/reopened",
        payload: {},
      },
      payload: {},
    });
    await harness.drain();
    const after = (await harness.readModel()).threads.find((thread) => thread.id === threadId);
    expect(after?.session).toEqual(before.session);
    expect(after?.latestTurn).toEqual(before.latestTurn);
    expect(after?.proposedPlans).toEqual(before.proposedPlans);
    expect(await harness.readTurnStartBinding(threadId, null)).toEqual(expectedBinding);

    harness.setProviderSession({
      provider: ProviderDriverKind.make("codex"),
      status: "running",
      runtimeMode: "approval-required",
      threadId,
      activeTurnId: newTurnId,
      createdAt: requestedAt,
      updatedAt: "2026-07-14T00:00:04.000Z",
    });
    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-new-pending-plan-implementation-start"),
      provider: ProviderDriverKind.make("codex"),
      threadId,
      turnId: newTurnId,
      createdAt: "2026-07-14T00:00:04.000Z",
      payload: {},
    });
    await harness.drain();
    const running = (await harness.readModel()).threads.find((thread) => thread.id === threadId);
    expect(running?.session?.activeTurnId).toBe(newTurnId);
    expect(running?.proposedPlans[0]?.implementationThreadId).toBe(threadId);
    expect(running?.proposedPlans[0]?.implementedAt).not.toBeNull();
    expect(await harness.readTurnStartBinding(threadId, newTurnId)).toEqual(expectedBinding);
    expect(await harness.readTurnStartBinding(threadId, null)).toBeNull();
  });

  it("clears active turn state when Codex reports an aborted turn", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-before-abort"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: now,
      turnId: asTurnId("turn-aborted"),
    });

    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" && thread.session?.activeTurnId === "turn-aborted",
    );

    harness.emit({
      type: "turn.aborted",
      eventId: asEventId("evt-turn-aborted"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:01.000Z",
      payload: {
        reason: "Turn aborted by Codex.",
      },
    });

    const thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.session?.status === "interrupted" &&
        entry.session?.activeTurnId === null &&
        entry.session?.lastError === "Turn aborted by Codex.",
    );
    expect(thread.session?.status).toBe("interrupted");
    expect(thread.session?.activeTurnId).toBeNull();
  });

  it("applies provider session.state.changed transitions directly", async () => {
    const harness = await createHarness();
    const waitingAt = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "session.state.changed",
      eventId: asEventId("evt-session-state-waiting"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: waitingAt,
      payload: {
        state: "waiting",
        reason: "awaiting approval",
      },
    });

    let thread = await waitForThread(
      harness.readModel,
      (entry) => entry.session?.status === "running" && entry.session?.activeTurnId === null,
    );
    expect(thread.session?.status).toBe("running");
    expect(thread.session?.lastError).toBeNull();

    harness.emit({
      type: "session.state.changed",
      eventId: asEventId("evt-session-state-error"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:00.000Z",
      payload: {
        state: "error",
        reason: "provider crashed",
      },
    });

    thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.session?.status === "error" &&
        entry.session?.activeTurnId === null &&
        entry.session?.lastError === "provider crashed",
    );
    expect(thread.session?.status).toBe("error");
    expect(thread.session?.lastError).toBe("provider crashed");

    harness.emit({
      type: "session.state.changed",
      eventId: asEventId("evt-session-state-stopped"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:00.000Z",
      payload: {
        state: "stopped",
      },
    });

    thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.session?.status === "stopped" &&
        entry.session?.activeTurnId === null &&
        entry.session?.lastError === "provider crashed",
    );
    expect(thread.session?.status).toBe("stopped");
    expect(thread.session?.lastError).toBe("provider crashed");

    // Recovery must describe a newly ready runtime, not the registered mock
    // session that predated the crash or a replay of its initialization.
    const recoveredAt = "2026-01-01T00:00:01.000Z";
    harness.setProviderSession({
      provider: ProviderDriverKind.make("codex"),
      status: "ready",
      runtimeMode: "approval-required",
      threadId: asThreadId("thread-1"),
      createdAt: recoveredAt,
      updatedAt: recoveredAt,
    });
    harness.emit({
      type: "session.state.changed",
      eventId: asEventId("evt-session-state-ready"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: recoveredAt,
      payload: {
        state: "ready",
      },
    });

    thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.session?.status === "ready" &&
        entry.session?.activeTurnId === null &&
        entry.session?.lastError === null,
    );
    expect(thread.session?.status).toBe("ready");
    expect(thread.session?.lastError).toBeNull();
  });

  it.each(["thread.state.changed", "session.started", "thread.started"] as const)(
    "retains a failed session through late startup events until registered %s recovery",
    async (recoveryEventType) => {
      const harness = await createHarness();
      const threadId = asThreadId("thread-1");
      const providerInstanceId = ProviderInstanceId.make("codex");
      const failureAt = "2026-01-01T00:00:01.000Z";

      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("cmd-session-failed-before-late-heartbeats"),
          threadId,
          session: {
            threadId,
            status: "ready",
            providerName: "codex",
            providerInstanceId,
            runtimeMode: "approval-required",
            activeTurnId: null,
            lastError: "Codex session resume failed.",
            updatedAt: failureAt,
          },
          createdAt: failureAt,
        }),
      );
      harness.clearProviderSessions();

      harness.emit({
        type: "session.state.changed",
        eventId: asEventId("evt-stale-session-starting-after-failure"),
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId,
        threadId,
        createdAt: "2026-01-01T00:00:02.000Z",
        payload: { state: "starting" },
      });
      harness.emit({
        type: "thread.state.changed",
        eventId: asEventId("evt-stale-thread-idle-after-failure"),
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId,
        threadId,
        createdAt: "2026-01-01T00:00:03.000Z",
        payload: { state: "idle" },
      });
      harness.emit({
        type: "session.started",
        eventId: asEventId("evt-stale-session-started-after-failure"),
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId,
        threadId,
        createdAt: "2026-01-01T00:00:04.000Z",
      });
      harness.emit({
        type: "thread.started",
        eventId: asEventId("evt-stale-thread-started-after-failure"),
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId,
        threadId,
        createdAt: "2026-01-01T00:00:05.000Z",
      });
      await harness.drain();

      let thread = await waitForThread(
        harness.readModel,
        (entry) => entry.session?.lastError === "Codex session resume failed.",
      );
      expect(thread.session?.status).toBe("ready");
      expect(thread.session?.activeTurnId).toBeNull();

      harness.setProviderSession({
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId,
        status: "ready",
        runtimeMode: "approval-required",
        threadId,
        createdAt: failureAt,
        updatedAt: "2026-01-01T00:00:06.000Z",
      });
      const recoveryEvent = {
        eventId: asEventId("evt-authoritative-startup-after-recovery"),
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId,
        threadId,
        createdAt: "2026-01-01T00:00:06.000Z",
      };
      harness.emit(
        recoveryEventType === "thread.state.changed"
          ? { ...recoveryEvent, type: recoveryEventType, payload: { state: "idle" } }
          : { ...recoveryEvent, type: recoveryEventType },
      );
      await harness.drain();

      thread = await waitForThread(
        harness.readModel,
        (entry) => entry.session?.status === "ready" && entry.session.lastError === null,
      );
      expect(thread.session?.lastError).toBeNull();
    },
  );

  it.each([
    ["2026-01-01T00:00:01.000Z", "2026-01-01T00:00:01.000Z"],
    ["2026-01-01T00:00:03.000Z", "2026-01-01T00:00:01.000Z"],
    ["2026-01-01T00:00:01.000Z", "2026-01-01T00:00:03.000Z"],
  ])(
    "keeps a rejected turn visible with a registered session (event %s, session %s)",
    async (eventAt, sessionAt) => {
      const harness = await createHarness();
      const threadId = asThreadId("thread-1");
      const failureAt = "2026-01-01T00:00:02.000Z";
      const detail =
        "Another conversation controls this desktop. Wait for its turn to finish or select another desktop.";
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("desktop-send-rejected"),
          threadId,
          session: {
            threadId,
            status: "ready",
            providerName: "codex",
            runtimeMode: "approval-required",
            activeTurnId: null,
            lastError: detail,
            updatedAt: failureAt,
          },
          createdAt: failureAt,
        }),
      );
      harness.setProviderSession({
        provider: ProviderDriverKind.make("codex"),
        threadId,
        status: "ready",
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: sessionAt,
      });
      const common = { provider: ProviderDriverKind.make("codex"), threadId, createdAt: eventAt };
      harness.emit({
        ...common,
        type: "session.state.changed",
        eventId: asEventId("late-starting"),
        payload: { state: "starting" },
      });
      harness.emit({
        ...common,
        type: "session.state.changed",
        eventId: asEventId("late-ready"),
        payload: { state: "ready" },
      });
      harness.emit({
        ...common,
        type: "thread.state.changed",
        eventId: asEventId("late-idle"),
        payload: { state: "idle" },
      });
      harness.emit({
        ...common,
        type: "session.started",
        eventId: asEventId("late-session-started"),
      });
      harness.emit({
        ...common,
        type: "thread.started",
        eventId: asEventId("late-thread-started"),
      });
      await harness.drain();
      const rejected = (await harness.readModel()).threads.find((thread) => thread.id === threadId);
      expect(rejected?.session).toMatchObject({
        status: "ready",
        activeTurnId: null,
        lastError: detail,
        updatedAt: failureAt,
      });

      // A new explicit send still clears the old failure and can start normally.
      const retryAt = "2026-01-01T00:00:04.000Z";
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("desktop-send-retry"),
          threadId,
          message: {
            messageId: MessageId.make("retry-message"),
            role: "user",
            text: "Retry",
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt: retryAt,
        }),
      );
      harness.emit({
        ...common,
        type: "turn.started",
        eventId: asEventId("retry-started"),
        turnId: asTurnId("retry-turn"),
        createdAt: retryAt,
      });
      await harness.drain();
      const retried = (await harness.readModel()).threads.find((thread) => thread.id === threadId);
      expect(retried?.session).toMatchObject({
        status: "running",
        activeTurnId: "retry-turn",
        lastError: null,
      });
    },
  );

  it("does not clear active turn when session/thread started arrives mid-turn", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-midturn-lifecycle"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-midturn-lifecycle"),
    });

    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" &&
        thread.session?.activeTurnId === "turn-midturn-lifecycle",
    );

    harness.emit({
      type: "thread.started",
      eventId: asEventId("evt-thread-started-midturn-lifecycle"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: asThreadId("thread-1"),
    });
    harness.emit({
      type: "session.started",
      eventId: asEventId("evt-session-started-midturn-lifecycle"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: asThreadId("thread-1"),
    });

    await harness.drain();
    const midReadModel = await harness.readModel();
    const midThread = midReadModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(midThread?.session?.status).toBe("running");
    expect(midThread?.session?.activeTurnId).toBe("turn-midturn-lifecycle");

    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-turn-completed-midturn-lifecycle"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-midturn-lifecycle"),
      status: "completed",
    });

    await waitForThread(
      harness.readModel,
      (thread) => thread.session?.status === "ready" && thread.session?.activeTurnId === null,
    );
  });

  it("accepts claude turn lifecycle when seeded thread id is a synthetic placeholder", async () => {
    const harness = await createHarness();
    const seededAt = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-seed-claude-placeholder"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "ready",
          providerName: "claudeAgent",
          runtimeMode: "approval-required",
          activeTurnId: null,
          updatedAt: seededAt,
          lastError: null,
        },
        createdAt: seededAt,
      }),
    );

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-claude-placeholder"),
      provider: ProviderDriverKind.make("claudeAgent"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-claude-placeholder"),
    });

    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" &&
        thread.session?.activeTurnId === "turn-claude-placeholder",
    );

    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-turn-completed-claude-placeholder"),
      provider: ProviderDriverKind.make("claudeAgent"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-claude-placeholder"),
      status: "completed",
    });

    await waitForThread(
      harness.readModel,
      (thread) => thread.session?.status === "ready" && thread.session?.activeTurnId === null,
    );
  });

  it("ignores auxiliary turn completions from a different provider thread", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-primary"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-primary"),
    });

    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" && thread.session?.activeTurnId === "turn-primary",
    );

    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-turn-completed-aux"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-aux"),
      status: "completed",
    });

    await harness.drain();
    const midReadModel = await harness.readModel();
    const midThread = midReadModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(midThread?.session?.status).toBe("running");
    expect(midThread?.session?.activeTurnId).toBe("turn-primary");

    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-turn-completed-primary"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-primary"),
      status: "completed",
    });

    await waitForThread(
      harness.readModel,
      (thread) => thread.session?.status === "ready" && thread.session?.activeTurnId === null,
    );
  });

  it("maps canonical content delta/item completed into finalized assistant messages", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-1"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-2"),
      itemId: asItemId("item-1"),
      payload: {
        streamKind: "assistant_text",
        delta: "hello",
      },
    });
    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-2"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-2"),
      itemId: asItemId("item-1"),
      payload: {
        streamKind: "assistant_text",
        delta: " world",
      },
    });
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-message-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-2"),
      itemId: asItemId("item-1"),
      payload: {
        itemType: "assistant_message",
        status: "completed",
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-1" && !message.streaming,
      ),
    );
    const message = thread.messages.find(
      (entry: ProviderRuntimeTestMessage) => entry.id === "assistant:item-1",
    );
    expect(message?.text).toBe("hello world");
    expect(message?.streaming).toBe(false);
  });

  it("projects bounded root Codex async questions without opening a user-input callback", async () => {
    const logMessages: unknown[] = [];
    const harness = await createHarness({ logMessages });
    const event = codexAsyncQuestionCompletion("async-root", [
      { title: "Which approach?", options: ["Minimal", "Complete", "Minimal", 42] },
      { title: "Any other constraints?" },
      { title: "", options: ["invalid"] },
      { title: "x".repeat(4_097), options: ["oversized"] },
      { title: "Malformed suggestions", options: "not-an-array" },
    ]);
    harness.emit(event);

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some((activity) => activity.kind === "provider.async-questions"),
    );
    const activity = thread.activities.find((entry) => entry.kind === "provider.async-questions");
    expect(activity).toMatchObject({
      kind: "provider.async-questions",
      summary: "Follow-up questions",
      tone: "info",
      turnId: "turn-async-questions",
      payload: {
        itemId: "async-root",
        questions: [
          { title: "Which approach?", options: ["Minimal", "Complete"] },
          { title: "Any other constraints?", options: [] },
        ],
      },
    });
    expect(activity?.id).toMatch(/^codex-async-questions:[a-f0-9]{64}$/);
    expect(Object.keys(activity?.payload as object).toSorted()).toEqual(["itemId", "questions"]);
    expect(thread.activities.some((entry) => entry.kind.startsWith("user-input."))).toBe(false);
    expect(thread.activities.some((entry) => entry.kind.startsWith("approval."))).toBe(false);
    expect(thread.session?.status).toBe("ready");
    expect(thread.session?.activeTurnId).toBeNull();
    expect(thread.messages.find((entry) => entry.id === "assistant:async-root")?.text).toBe(
      "Which approach should I use? Work continues while you decide.",
    );
    expect(JSON.stringify(activity)).not.toContain("private-question-extra-sentinel");
    expect(JSON.stringify(logMessages)).not.toContain("Which approach?");
    expect(JSON.stringify(logMessages)).not.toContain("private-question-extra-sentinel");
  });

  it("does not reopen Codex async questions when completion gets a new replay event identity", async () => {
    const harness = await createHarness();
    const first = codexAsyncQuestionCompletion("async-replay", [
      { title: "Which approach?", options: ["Minimal", "Complete"] },
    ]);
    harness.emit(first);
    const initialThread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some((activity) => activity.kind === "provider.async-questions"),
    );
    const initial = initialThread.activities.find(
      (activity) => activity.kind === "provider.async-questions",
    );

    // A backfill or replay can mint a new runtime id/time for the same native
    // item. Even changed duplicate metadata must retain the original activity
    // and receipt, otherwise a previously answered card would reopen.
    const replay = codexAsyncQuestionCompletion("async-replay", [
      { title: "Changed duplicate", options: ["New suggestion"] },
    ]);
    harness.emit({
      ...replay,
      eventId: asEventId("evt-async-questions-replayed-different-id"),
      createdAt: "2026-01-01T00:01:00.000Z",
    });
    harness.emit({
      type: "runtime.warning",
      eventId: asEventId("evt-async-questions-replay-drained"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: first.createdAt,
      threadId: first.threadId,
      payload: { message: "Replay drained" },
    });
    const replayedThread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some((activity) => activity.id === "evt-async-questions-replay-drained"),
    );
    expect(
      replayedThread.activities.filter((entry) => entry.kind === "provider.async-questions"),
    ).toEqual([initial]);
  });

  it("ignores child, malformed, incomplete, and compacted Codex async-question metadata", async () => {
    const harness = await createHarness();
    const valid = codexAsyncQuestionCompletion("async-invalid", [
      { title: "Which approach?", options: ["Minimal", "Complete"] },
    ]);
    const data = valid.payload.data as {
      threadId: string;
      turnId: string;
      item: Record<string, unknown>;
    };
    const candidates: ReadonlyArray<Partial<typeof valid>> = [
      // Child assistant output is routed onto the parent canonical turn, but
      // its native turn/thread remains in the original app-server payload.
      { payload: { ...valid.payload, data: { ...data, threadId: "child", turnId: "child-turn" } } },
      { provider: ProviderDriverKind.make("claude") },
      { raw: { ...valid.raw!, source: "codex.app-server.request" } },
      { raw: { ...valid.raw!, method: "item/started" } },
      { payload: { ...valid.payload, status: "inProgress" } },
      {
        payload: { ...valid.payload, data: { ...data, item: { ...data.item, id: "wrong-item" } } },
      },
      { payload: { ...valid.payload, data: { ...data, item: { ...data.item, text: "" } } } },
      { payload: { ...valid.payload, data: { ...data, item: { ...data.item, delivery: null } } } },
      {
        payload: {
          ...valid.payload,
          data: { ...data, item: { ...data.item, questions: [null, {}] } },
        },
      },
      {
        compaction: {
          version: 1,
          originalEncodedBytes: 300_000,
          compactedEncodedBytes: 10_000,
          sha256: "a".repeat(64),
          truncatedStrings: 1,
          omittedArrayItems: 0,
          omittedObjectKeys: 0,
          depthOmissions: 0,
        },
      },
    ];
    for (const [index, override] of candidates.entries()) {
      harness.emit({ ...valid, ...override, eventId: asEventId(`evt-async-invalid-${index}`) });
    }
    harness.emit({
      type: "runtime.warning",
      eventId: asEventId("evt-async-invalid-drained"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: valid.createdAt,
      threadId: valid.threadId,
      payload: { message: "Invalid metadata drained" },
    });
    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some((activity) => activity.id === "evt-async-invalid-drained"),
    );
    expect(thread.activities.some((entry) => entry.kind === "provider.async-questions")).toBe(
      false,
    );
    expect(thread.activities.some((entry) => entry.kind.startsWith("user-input."))).toBe(false);
  });

  it("keeps interleaved Codex root and subagent assistant streams isolated", async () => {
    const harness = await createHarness({ serverSettings: { enableAssistantStreaming: true } });
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = asThreadId("thread-1");
    const turnId = asTurnId("turn-multi-agent-interleaved");
    const rootItemId = asItemId("item-root-message");
    const childItemId = asItemId("item-child-message");

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-multi-agent-turn-started"),
      provider: ProviderDriverKind.make("codex"),
      threadId,
      createdAt: now,
      turnId,
    });

    const emitDelta = (input: {
      readonly eventId: string;
      readonly providerThreadId: string;
      readonly itemId: ReturnType<typeof asItemId>;
      readonly delta: string;
    }) => {
      harness.emit({
        type: "content.delta",
        eventId: asEventId(input.eventId),
        provider: ProviderDriverKind.make("codex"),
        threadId,
        createdAt: now,
        turnId,
        itemId: input.itemId,
        providerRefs: {
          providerTurnId: "provider-parent-turn",
          providerItemId: input.itemId,
        },
        raw: {
          source: "codex.app-server.notification",
          method: "item/agentMessage/delta",
          payload: {
            threadId: input.providerThreadId,
            turnId: "provider-parent-turn",
            itemId: input.itemId,
            delta: input.delta,
          },
        },
        payload: {
          streamKind: "assistant_text",
          delta: input.delta,
        },
      });
    };

    emitDelta({
      eventId: "evt-root-delta-1",
      providerThreadId: "provider-root-thread",
      itemId: rootItemId,
      delta: "Under",
    });
    emitDelta({
      eventId: "evt-child-delta-1",
      providerThreadId: "provider-child-thread",
      itemId: childItemId,
      delta: "Child",
    });
    emitDelta({
      eventId: "evt-root-delta-2",
      providerThreadId: "provider-root-thread",
      itemId: rootItemId,
      delta: "stood",
    });
    emitDelta({
      eventId: "evt-child-delta-2",
      providerThreadId: "provider-child-thread",
      itemId: childItemId,
      delta: " progress",
    });

    for (const completion of [
      {
        eventId: "evt-root-completed",
        providerThreadId: "provider-root-thread",
        itemId: rootItemId,
        text: "Understood",
      },
      {
        eventId: "evt-child-completed",
        providerThreadId: "provider-child-thread",
        itemId: childItemId,
        text: "Child progress",
      },
    ]) {
      harness.emit({
        type: "item.completed",
        eventId: asEventId(completion.eventId),
        provider: ProviderDriverKind.make("codex"),
        threadId,
        createdAt: now,
        turnId,
        itemId: completion.itemId,
        providerRefs: {
          providerTurnId: "provider-parent-turn",
          providerItemId: completion.itemId,
        },
        raw: {
          source: "codex.app-server.notification",
          method: "item/completed",
          payload: {
            threadId: completion.providerThreadId,
            turnId: "provider-parent-turn",
            item: {
              type: "agentMessage",
              id: completion.itemId,
              text: completion.text,
            },
          },
        },
        payload: {
          itemType: "assistant_message",
          status: "completed",
          detail: completion.text,
        },
      });
    }

    const thread = await waitForThread(harness.readModel, (entry) => {
      const root = entry.messages.find(
        (message: ProviderRuntimeTestMessage) => message.id === "assistant:item-root-message",
      );
      const child = entry.messages.find(
        (message: ProviderRuntimeTestMessage) => message.id === "assistant:item-child-message",
      );
      return root?.streaming === false && child?.streaming === false;
    });
    const root = thread.messages.find(
      (message: ProviderRuntimeTestMessage) => message.id === "assistant:item-root-message",
    );
    const child = thread.messages.find(
      (message: ProviderRuntimeTestMessage) => message.id === "assistant:item-child-message",
    );

    expect(root?.text).toBe("Understood");
    expect(child?.text).toBe("Child progress");
  });

  it("deduplicates replayed streaming provider runtime events", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const turnId = asTurnId("turn-replayed-runtime-event");
    const itemId = asItemId("item-replayed-runtime-event");
    const deltaEvent = {
      type: "content.delta",
      eventId: asEventId("evt-replayed-delta"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
      itemId,
      payload: {
        streamKind: "assistant_text",
        delta: "hello",
      },
    };
    const completedEvent = {
      type: "item.completed",
      eventId: asEventId("evt-replayed-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
      itemId,
      payload: {
        itemType: "assistant_message",
        status: "completed",
      },
    };

    harness.emit(deltaEvent);
    harness.emit(deltaEvent);
    harness.emit(deltaEvent);
    harness.emit(completedEvent);
    harness.emit(completedEvent);

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-replayed-runtime-event" && !message.streaming,
      ),
    );
    const matchingMessages = thread.messages.filter(
      (entry: ProviderRuntimeTestMessage) => entry.id === "assistant:item-replayed-runtime-event",
    );

    expect(matchingMessages).toHaveLength(1);
    expect(matchingMessages[0]?.text).toBe("hello");
    expect(matchingMessages[0]?.streaming).toBe(false);
  });

  it("recovers a trusted accepted steer exactly once across terminal replay", async () => {
    const recoveryDispatches: OrchestrationCommand[] = [];
    let captureRecoveryDispatches = false;
    const harness = await createHarness({
      failOnCodexSteerAcceptanceEvidenceRead: true,
      dispatchGate: (command, dispatch) => {
        if (captureRecoveryDispatches && command.type === "thread.turn.steer") {
          recoveryDispatches.push(command);
        }
        return dispatch(command);
      },
    });
    const threadId = asThreadId("thread-1");
    const staleTurnId = asTurnId("turn-terminal-unprocessed-steer");
    const messageId = asMessageId("user-message-terminal-unprocessed-steer");
    const prompt = "private recovery prompt must not appear in runtime diagnostics";
    const turnStartedAt = "2026-01-01T00:00:01.000Z";
    const steerSubmittedAt = "2026-01-01T00:00:02.000Z";
    const turnInterruptedAt = "2026-01-01T00:00:03.000Z";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-terminal-unprocessed-steer-turn-started"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: turnStartedAt,
      threadId,
      turnId: staleTurnId,
    });
    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" && thread.session.activeTurnId === staleTurnId,
    );

    // Persist the original user message against the active turn, then record
    // the trusted command-boundary acceptance that ProviderCommandReactor
    // writes only after the provider service call returns successfully.
    const steerReceipt = await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.steer",
        commandId: CommandId.make("cmd-original-terminal-unprocessed-steer"),
        threadId,
        message: {
          messageId,
          role: "user",
          text: prompt,
          attachments: [],
        },
        createdAt: steerSubmittedAt,
      }),
    );
    await waitForThread(harness.readModel, (thread) =>
      thread.messages.some((message) => message.id === messageId && message.turnId === staleTurnId),
    );
    await Effect.runPromise(
      harness.engine.dispatch(
        buildCodexSteerAcceptedActivityCommand({
          threadId,
          turnId: staleTurnId,
          messageId,
          intentSequence: steerReceipt.sequence,
          createdAt: steerSubmittedAt,
        }),
      ),
    );
    const terminalEvent = {
      type: "turn.completed",
      eventId: asEventId("evt-terminal-unprocessed-steer-turn-interrupted"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: turnInterruptedAt,
      threadId,
      turnId: staleTurnId,
      payload: { state: "interrupted" },
    } as const;
    captureRecoveryDispatches = true;
    harness.emit(terminalEvent);
    harness.emit(terminalEvent);
    await harness.drain();

    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.latestTurn?.turnId === staleTurnId &&
        thread.latestTurn.state === "interrupted" &&
        thread.session?.activeTurnId === null,
    );

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some(
        (activity) =>
          activity.kind === "runtime.warning" &&
          activity.summary === "Steer continued as next turn" &&
          (activity.payload as Readonly<Record<string, unknown>> | undefined)?.messageId ===
            messageId,
      ),
    );
    expect(recoveryDispatches).toHaveLength(1);
    expect(recoveryDispatches[0]).toMatchObject({
      type: "thread.turn.steer",
      threadId,
      message: {
        messageId,
        role: "user",
        text: prompt,
        attachments: [],
      },
      terminalRecovery: { staleTurnId, intentSequence: steerReceipt.sequence },
      createdAt: turnInterruptedAt,
    });
    expect(recoveryDispatches[0]?.commandId).toMatch(
      /^server:terminal-unprocessed-codex-steer:[a-f0-9]{64}:dispatch$/,
    );

    const recoveryActivity = thread.activities.find(
      (activity) =>
        activity.kind === "runtime.warning" &&
        activity.summary === "Steer continued as next turn" &&
        (activity.payload as Readonly<Record<string, unknown>> | undefined)?.messageId ===
          messageId,
    );
    expect(recoveryActivity?.kind).toBe("runtime.warning");
    expect(recoveryActivity?.payload).toMatchObject({
      recovery: CODEX_TERMINAL_STEER_RECOVERY,
      messageId,
      staleTurnId,
    });
    expect(JSON.stringify(recoveryActivity?.payload)).not.toContain(prompt);
  });

  it("deduplicates replayed buffered assistant deltas before finalization", async () => {
    const harness = await createHarness({ serverSettings: { enableAssistantStreaming: false } });
    const now = "2026-01-01T00:00:00.000Z";
    const turnId = asTurnId("turn-buffered-replayed-runtime-event");
    const itemId = asItemId("item-buffered-replayed-runtime-event");
    const deltaEvent = {
      type: "content.delta",
      eventId: asEventId("evt-buffered-replayed-delta"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
      itemId,
      payload: {
        streamKind: "assistant_text",
        delta: "buffered hello",
      },
    };

    harness.emit(deltaEvent);
    harness.emit(deltaEvent);
    harness.emit(deltaEvent);
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-buffered-replayed-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
      itemId,
      payload: {
        itemType: "assistant_message",
        status: "completed",
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-buffered-replayed-runtime-event" && !message.streaming,
      ),
    );
    const matchingMessages = thread.messages.filter(
      (entry: ProviderRuntimeTestMessage) =>
        entry.id === "assistant:item-buffered-replayed-runtime-event",
    );

    expect(matchingMessages).toHaveLength(1);
    expect(matchingMessages[0]?.text).toBe("buffered hello");
    expect(matchingMessages[0]?.streaming).toBe(false);
  });

  it("uses assistant item completion detail when no assistant deltas were streamed", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-assistant-item-completed-no-delta"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-no-delta"),
      itemId: asItemId("item-no-delta"),
      payload: {
        itemType: "assistant_message",
        status: "completed",
        detail: "assistant-only final text",
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-no-delta" && !message.streaming,
      ),
    );
    const message = thread.messages.find(
      (entry: ProviderRuntimeTestMessage) => entry.id === "assistant:item-no-delta",
    );
    expect(message?.text).toBe("assistant-only final text");
    expect(message?.streaming).toBe(false);
  });

  it("appends missing suffix from assistant item completion detail after a streamed prefix", async () => {
    const harness = await createHarness({ serverSettings: { enableAssistantStreaming: true } });
    const now = "2026-01-01T00:00:00.000Z";
    const turnId = asTurnId("turn-completion-prefix-repair");
    const itemId = asItemId("item-completion-prefix-repair");
    const finalText = "Here’s a table:\n\n| A | B |\n|---|---|\n";

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-completion-prefix-repair-delta"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
      itemId,
      payload: {
        streamKind: "assistant_text",
        delta: "Here",
      },
    });

    await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-completion-prefix-repair" &&
          message.streaming &&
          message.text === "Here",
      ),
    );

    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-completion-prefix-repair-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
      itemId,
      payload: {
        itemType: "assistant_message",
        status: "completed",
        detail: finalText,
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-completion-prefix-repair" && !message.streaming,
      ),
    );
    const message = thread.messages.find(
      (entry: ProviderRuntimeTestMessage) => entry.id === "assistant:item-completion-prefix-repair",
    );

    expect(message?.text).toBe(finalText);
    expect(message?.streaming).toBe(false);
  });

  it.each([
    {
      whitespace: "trailing newline",
      firstChunk: "The",
      finalText: "The complete paragraph retains its final newline.\n",
    },
    {
      whitespace: "leading spaces",
      firstChunk: "  I",
      finalText: "  I retain the leading spaces in the complete answer.\n",
    },
    {
      whitespace: "CRLF and Unicode",
      firstChunk: "Both",
      finalText: "Both café and 日本語 retain Unicode 😀 and CRLF.\r\n",
    },
  ])(
    "repairs exact late assistant completion with $whitespace across the wire without reopening an older terminal turn",
    async ({ firstChunk, finalText }) => {
      const logMessages: unknown[] = [];
      const harness = await createHarness({
        serverSettings: { enableAssistantStreaming: true },
        logMessages,
      });
      const threadId = asThreadId("thread-1");
      const oldTurnId = asTurnId("turn-late-assistant-old");
      const newTurnId = asTurnId("turn-late-assistant-new");
      const itemId = RuntimeItemId.make("item-late-assistant");
      const messageId = "assistant:item-late-assistant";
      const startedAt = "2026-01-01T00:00:01.000Z";
      const completedAt = "2026-01-01T00:00:02.000Z";
      const newStartedAt = "2026-01-01T00:00:03.000Z";
      const lateAt = "2026-01-01T00:00:04.000Z";

      harness.emit({
        type: "turn.started",
        eventId: asEventId("evt-late-assistant-old-start"),
        provider: ProviderDriverKind.make("codex"),
        threadId,
        turnId: oldTurnId,
        createdAt: startedAt,
      });
      await waitForThread(
        harness.readModel,
        (thread) => thread.session?.activeTurnId === oldTurnId,
      );
      harness.emit({
        type: "turn.completed",
        eventId: asEventId("evt-late-assistant-old-complete"),
        provider: ProviderDriverKind.make("codex"),
        threadId,
        turnId: oldTurnId,
        createdAt: completedAt,
        payload: { state: "completed" },
      });
      await waitForThread(harness.readModel, (thread) => thread.latestTurn?.state === "completed");
      harness.emit({
        type: "turn.started",
        eventId: asEventId("evt-late-assistant-new-start"),
        provider: ProviderDriverKind.make("codex"),
        threadId,
        turnId: newTurnId,
        createdAt: newStartedAt,
      });
      const before = await waitForThread(
        harness.readModel,
        (thread) => thread.session?.activeTurnId === newTurnId,
      );
      const readOldTurn = () =>
        runtime!.runPromise(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            return yield* sql<{ readonly state: string; readonly completedAt: string | null }>`
            SELECT state, completed_at AS "completedAt"
            FROM projection_turns
            WHERE thread_id = ${threadId} AND turn_id = ${oldTurnId}
          `;
          }),
        );
      const oldTurnBefore = await readOldTurn();
      expect(oldTurnBefore).toEqual([{ state: "completed", completedAt }]);

      // Late child/root output may still name the terminal turn while a newer
      // turn runs. The first tiny chunk becomes a non-streaming snapshot row;
      // later appends intentionally cannot reopen it. Exact item completion is
      // the content-only repair boundary, including every final whitespace unit.
      for (const [index, delta] of [firstChunk, finalText.slice(firstChunk.length)].entries()) {
        harness.emit({
          type: "content.delta",
          eventId: asEventId(`evt-late-assistant-delta-${index}`),
          provider: ProviderDriverKind.make("codex"),
          threadId,
          turnId: oldTurnId,
          itemId,
          createdAt: lateAt,
          payload: { streamKind: "assistant_text", delta },
        });
      }
      await harness.drain();
      const fragmented = await waitForThread(harness.readModel, (thread) =>
        thread.messages.some((message) => message.id === messageId),
      );
      expect(fragmented.messages.find((message) => message.id === messageId)).toMatchObject({
        text: firstChunk,
        streaming: false,
        createdAt: completedAt,
        updatedAt: completedAt,
      });

      // Production daemon persistence/transport crosses this exact schema JSON
      // boundary. Feeding a typed object directly hid the old detail transform,
      // which trimmed final whitespace and broke the strict stream commitment.
      const completion = decodeProviderRuntimeEventJson(
        encodeProviderRuntimeEventJson({
          type: "item.completed",
          eventId: asEventId("evt-late-assistant-item-complete"),
          provider: ProviderDriverKind.make("codex"),
          threadId,
          turnId: oldTurnId,
          itemId,
          createdAt: lateAt,
          payload: { itemType: "assistant_message", status: "completed", detail: finalText },
        }),
      );
      harness.emit(completion);
      const repaired = await waitForThread(harness.readModel, (thread) =>
        thread.messages.some((message) => message.id === messageId && message.text === finalText),
      );
      expect(repaired.messages.find((message) => message.id === messageId)).toMatchObject({
        turnId: oldTurnId,
        text: finalText,
        streaming: false,
        createdAt: completedAt,
        updatedAt: completedAt,
      });
      expect(repaired.session).toEqual(before.session);
      expect(repaired.latestTurn).toEqual(before.latestTurn);
      expect(await readOldTurn()).toEqual(oldTurnBefore);

      // Replaying the same completion cannot append the answer twice or produce
      // a mismatch warning merely because the old turn remains terminal. Its
      // content-only authority must also preserve both turn lifecycles again.
      harness.emit(completion);
      await harness.drain();
      const replayed = await harness.readModel();
      const replayedThread = replayed.threads.find((thread) => thread.id === threadId);
      expect(replayedThread?.messages.find((message) => message.id === messageId)).toMatchObject({
        turnId: oldTurnId,
        text: finalText,
        streaming: false,
        createdAt: completedAt,
        updatedAt: completedAt,
      });
      expect(replayedThread?.session).toEqual(before.session);
      expect(replayedThread?.latestTurn).toEqual(before.latestTurn);
      expect(await readOldTurn()).toEqual(oldTurnBefore);
      expect(
        logMessages.filter(
          (message) =>
            Array.isArray(message) && message[0] === "provider.assistantCompletion/textMismatch",
        ),
      ).toEqual([]);
    },
  );

  it("consolidates a completed assistant stream without appending it twice", async () => {
    const harness = await createHarness({ serverSettings: { enableAssistantStreaming: true } });
    const now = "2026-01-01T00:00:00.000Z";
    const turnId = asTurnId("turn-completion-stream-consolidation");
    const itemId = asItemId("item-completion-stream-consolidation");
    const firstChunk = "First";
    const remainingText =
      " streamed paragraph is complete. Another sentence verifies terminal replacement.";
    const finalText = `${firstChunk}${remainingText}`;

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-completion-stream-consolidation-first"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
      itemId,
      payload: {
        streamKind: "assistant_text",
        delta: firstChunk,
      },
    });
    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-completion-stream-consolidation-rest"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
      itemId,
      payload: {
        streamKind: "assistant_text",
        delta: remainingText,
      },
    });
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-completion-stream-consolidation-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
      itemId,
      payload: {
        itemType: "assistant_message",
        status: "completed",
        detail: finalText,
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-completion-stream-consolidation" && !message.streaming,
      ),
    );
    const message = thread.messages.find(
      (entry: ProviderRuntimeTestMessage) =>
        entry.id === "assistant:item-completion-stream-consolidation",
    );
    expect(message?.text).toBe(finalText);

    const events = await Effect.runPromise(
      Stream.runCollect(harness.engine.readEvents(0)).pipe(
        Effect.map((chunk) => Array.from(chunk)),
      ),
    );
    const messageEvents = events.filter(
      (event): event is Extract<(typeof events)[number], { type: "thread.message-sent" }> =>
        event.type === "thread.message-sent" &&
        event.payload.messageId === "assistant:item-completion-stream-consolidation",
    );
    expect(
      messageEvents
        .filter((event) => event.payload.streaming)
        .map((event) => event.payload.text)
        .join(""),
    ).toBe(finalText);
    expect(messageEvents.at(-1)?.payload).toMatchObject({
      streaming: false,
      text: finalText,
    });
  });

  it("appends missing suffix from assistant item completion detail after streamed prefix and buffered tail", async () => {
    const harness = await createHarness({ serverSettings: { enableAssistantStreaming: true } });
    const now = "2026-01-01T00:00:00.000Z";
    const turnId = asTurnId("turn-completion-prefix-buffered-tail-repair");
    const itemId = asItemId("item-completion-prefix-buffered-tail-repair");
    const finalText = "Here is the complete answer.";

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-completion-buffered-tail-repair-delta-1"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
      itemId,
      payload: {
        streamKind: "assistant_text",
        delta: "Here",
      },
    });

    await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-completion-prefix-buffered-tail-repair" &&
          message.streaming &&
          message.text === "Here",
      ),
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-completion-buffered-tail-repair-delta-2"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
      itemId,
      payload: {
        streamKind: "assistant_text",
        delta: " is",
      },
    });
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-completion-buffered-tail-repair-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
      itemId,
      payload: {
        itemType: "assistant_message",
        status: "completed",
        detail: finalText,
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-completion-prefix-buffered-tail-repair" &&
          !message.streaming,
      ),
    );
    const message = thread.messages.find(
      (entry: ProviderRuntimeTestMessage) =>
        entry.id === "assistant:item-completion-prefix-buffered-tail-repair",
    );

    expect(message?.text).toBe(finalText);
    expect(message?.streaming).toBe(false);
  });

  it.each([
    { finalText: "Different completed provider text.", reason: "completion-prefix-mismatch" },
    { finalText: "Streamed", reason: "completion-shorter-than-stream" },
    { finalText: " Streamed provider text.", reason: "completion-prefix-mismatch" },
  ])(
    "preserves streamed output and reports only counts for $reason",
    async ({ finalText, reason }) => {
      const logMessages: unknown[] = [];
      const harness = await createHarness({
        serverSettings: { enableAssistantStreaming: true },
        logMessages,
      });
      const now = "2026-01-01T00:00:00.000Z";
      const turnId = asTurnId("turn-divergent-completion");
      const itemId = RuntimeItemId.make("item-divergent-completion");
      const streamedText = "Streamed provider text.";

      harness.emit({
        type: "content.delta",
        eventId: asEventId("evt-divergent-completion-delta"),
        provider: ProviderDriverKind.make("codex"),
        createdAt: now,
        threadId: asThreadId("thread-1"),
        turnId,
        itemId,
        payload: {
          streamKind: "assistant_text",
          delta: streamedText,
        },
      });
      await waitForThread(harness.readModel, (entry) =>
        entry.messages.some(
          (message: ProviderRuntimeTestMessage) =>
            message.id === "assistant:item-divergent-completion" && message.streaming,
        ),
      );

      // Transport must preserve a real leading-space mismatch as faithfully as
      // accepted whitespace; normalization cannot grant replacement authority.
      const completion = decodeProviderRuntimeEventJson(
        encodeProviderRuntimeEventJson({
          type: "item.completed",
          eventId: asEventId("evt-divergent-completion-completed"),
          provider: ProviderDriverKind.make("codex"),
          createdAt: now,
          threadId: asThreadId("thread-1"),
          turnId,
          itemId,
          payload: {
            itemType: "assistant_message",
            status: "completed",
            detail: finalText,
          },
        }),
      );
      harness.emit(completion);

      const thread = await waitForThread(harness.readModel, (entry) =>
        entry.messages.some(
          (message: ProviderRuntimeTestMessage) =>
            message.id === "assistant:item-divergent-completion" && !message.streaming,
        ),
      );
      expect(
        thread.messages.find(
          (message: ProviderRuntimeTestMessage) =>
            message.id === "assistant:item-divergent-completion",
        )?.text,
      ).toBe(streamedText);
      harness.emit(completion);
      await harness.drain();
      // Exact payload equality is also the privacy assertion: no source text,
      // native identifiers, paths or commitment digests enter the diagnostic.
      expect(
        logMessages.filter(
          (message) =>
            Array.isArray(message) && message[0] === "provider.assistantCompletion/textMismatch",
        ),
      ).toEqual([
        [
          "provider.assistantCompletion/textMismatch",
          {
            provider: "codex",
            reason,
            streamedCodeUnits: streamedText.length,
            completionCodeUnits: finalText.length,
          },
        ],
      ]);
    },
  );

  it("ignores Codex snapshot backfill assistant completions that duplicate live assistant output", async () => {
    const harness = await createHarness({ serverSettings: { enableAssistantStreaming: false } });
    const now = "2026-01-01T00:00:00.000Z";
    const turnId = asTurnId("turn-snapshot-backfill-dedup");
    const duplicateText = "B214 design is running now under global defaults.";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-snapshot-backfill-dedup"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
    });
    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-live-message-delta-snapshot-backfill-dedup"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
      itemId: asItemId("msg_live_1"),
      payload: {
        streamKind: "assistant_text",
        delta: duplicateText,
      },
    });
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-live-message-completed-snapshot-backfill-dedup"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:01.000Z",
      threadId: asThreadId("thread-1"),
      turnId,
      itemId: asItemId("msg_live_1"),
      payload: {
        itemType: "assistant_message",
        status: "completed",
      },
    });

    await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:msg_live_1" && message.text === duplicateText,
      ),
    );

    harness.emit({
      type: "item.completed",
      eventId: asEventId(
        "codex-snapshot:send-turn-follow-up:provider-thread-1:turn-snapshot-backfill-dedup:item-6768:item-completed",
      ),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:02.000Z",
      threadId: asThreadId("thread-1"),
      turnId,
      itemId: asItemId("item-6768"),
      payload: {
        itemType: "assistant_message",
        status: "completed",
        detail: duplicateText,
      },
    });

    await harness.drain();
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    const matchingMessages =
      thread?.messages.filter(
        (message: ProviderRuntimeTestMessage) =>
          message.turnId === turnId &&
          message.role === "assistant" &&
          message.text === duplicateText,
      ) ?? [];

    expect(matchingMessages.map((message) => message.id)).toEqual(["assistant:msg_live_1"]);
  });

  it("separates assistant item streams that overlap within one provider turn", async () => {
    const harness = await createHarness({ serverSettings: { enableAssistantStreaming: false } });
    const now = "2026-01-01T00:00:00.000Z";
    const turnId = asTurnId("turn-overlapping-assistant-items");

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-overlapping-items"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
    });

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-overlapping-item-a-delta"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
      itemId: asItemId("item-overlap-a"),
      payload: {
        streamKind: "assistant_text",
        delta: "first assistant item",
      },
    });

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-overlapping-item-b-delta"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
      itemId: asItemId("item-overlap-b"),
      payload: {
        streamKind: "assistant_text",
        delta: "second assistant item",
      },
    });

    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-overlapping-item-a-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
      itemId: asItemId("item-overlap-a"),
      payload: {
        itemType: "assistant_message",
        status: "completed",
      },
    });

    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-overlapping-item-b-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
      itemId: asItemId("item-overlap-b"),
      payload: {
        itemType: "assistant_message",
        status: "completed",
      },
    });

    const thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.messages.some(
          (message: ProviderRuntimeTestMessage) =>
            message.id === "assistant:item-overlap-a" &&
            message.text === "first assistant item" &&
            !message.streaming,
        ) &&
        entry.messages.some(
          (message: ProviderRuntimeTestMessage) =>
            message.id === "assistant:item-overlap-b" &&
            message.text === "second assistant item" &&
            !message.streaming,
        ),
    );

    expect(
      thread.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.text === "first assistant itemsecond assistant item",
      ),
    ).toBe(false);
  });

  it("preserves completed tool metadata on projected tool activities", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-tool-completed-with-data"),
      provider: ProviderDriverKind.make("testProvider"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-tool-completed"),
      itemId: asItemId("item-tool-completed"),
      payload: {
        itemType: "dynamic_tool_call",
        status: "completed",
        title: "Read file",
        data: {
          toolCallId: "tool-read-1",
          kind: "read",
          rawOutput: {
            content: 'import * as Effect from "effect/Effect"\n',
          },
        },
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) => activity.id === "evt-tool-completed-with-data",
      ),
    );
    const activity = thread.activities.find(
      (entry: ProviderRuntimeTestActivity) => entry.id === "evt-tool-completed-with-data",
    );
    const payload =
      activity?.payload && typeof activity.payload === "object"
        ? (activity.payload as Record<string, unknown>)
        : undefined;
    const data =
      payload?.data && typeof payload.data === "object"
        ? (payload.data as Record<string, unknown>)
        : undefined;
    const rawOutput =
      data?.rawOutput && typeof data.rawOutput === "object"
        ? (data.rawOutput as Record<string, unknown>)
        : undefined;

    expect(activity?.kind).toBe("tool.completed");
    expect(activity?.summary).toBe("Read file");
    expect(payload?.itemType).toBe("dynamic_tool_call");
    expect(payload?.detail).toBeUndefined();
    expect(data?.toolCallId).toBe("tool-read-1");
    expect(data?.kind).toBe("read");
    expect(rawOutput?.content).toMatch(/^\[content omitted: \d+ chars, \d+ lines\]$/);
  });

  it("persists ordinary task controls and exact foreground retraction as distinct durable activities", async () => {
    const harness = await createHarness();
    const reference = {
      taskId: "server-control",
      runtimeId: SubagentRuntimeId.make("00000000-0000-4000-8000-000000000001"),
      capability: {
        providerInstanceId: ProviderInstanceId.make("codex"),
        taskGeneration: "00000000-0000-4000-8000-000000000002",
        canStop: false,
        canBackground: true,
      },
    };
    const base = {
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-controls"),
    };
    harness.emit({
      ...base,
      type: "item.started",
      eventId: asEventId("control-item-start"),
      itemId: asItemId("tool"),
      payload: { itemType: "dynamic_tool_call", title: "Lookup", individualTaskControl: reference },
    });
    harness.emit({
      ...base,
      type: "item.updated",
      eventId: asEventId("control-item-retracted"),
      itemId: asItemId("tool"),
      payload: { itemType: "dynamic_tool_call", title: "Lookup" },
    });
    const nativeReference = {
      ...reference,
      taskId: "native-task",
      capability: { ...reference.capability, canStop: true },
    };
    harness.emit({
      ...base,
      type: "task.started",
      eventId: asEventId("control-native-start"),
      payload: {
        taskId: "native-task",
        taskType: "local_bash",
        individualTaskControl: nativeReference,
      },
    });
    harness.emit({
      ...base,
      type: "item.completed",
      eventId: asEventId("control-item-end"),
      itemId: asItemId("tool"),
      payload: { itemType: "dynamic_tool_call", status: "completed" },
    });
    harness.emit({
      ...base,
      type: "task.completed",
      eventId: asEventId("control-native-end"),
      payload: { taskId: "native-task", status: "completed" },
    });
    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some((activity) => activity.id === "control-native-end"),
    );
    const activities = thread.activities.filter((activity) =>
      String(activity.id).startsWith("control-"),
    );
    expect(activities).toHaveLength(5);
    expect(activities[0]?.payload).toMatchObject({
      itemId: "tool",
      individualTaskControl: reference,
    });
    expect(activities[1]?.payload).toMatchObject({ itemId: "tool" });
    expect(activities[1]?.payload).not.toHaveProperty("individualTaskControl");
    expect(activities[2]?.payload).toMatchObject({
      taskId: "native-task",
      individualTaskControl: nativeReference,
    });
    expect(activities.map((activity) => activity.kind)).toEqual([
      "tool.started",
      "tool.updated",
      "task.started",
      "tool.completed",
      "task.completed",
    ]);
  });

  it("projects only finite source ownership across all ordinary task and tool edges", async () => {
    const harness = await createHarness();
    const runtimeId = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000171");
    const base = {
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-owner"),
      subagentRuntimeId: runtimeId,
    };
    const child = { type: "child" as const, id: "exact-child" };
    const owners = [
      undefined,
      { type: "root" as const },
      child,
      { ...child, privateExtra: "private-owner-extra-sentinel" },
      { type: "child" as const, id: "bad\n" },
    ];
    const expectedKinds = [
      "tool.started",
      "tool.updated",
      "tool.completed",
      "task.started",
      "task.progress",
      "task.completed",
    ];
    for (const [index, taskOwner] of owners.entries()) {
      const item = {
        itemType: "context_compaction" as const,
        data: { taskOwner: child, receiverThreadIds: [child.id] },
        ...(taskOwner ? { taskOwner } : {}),
      };
      const task = { taskId: `task-${index}`, ...(taskOwner ? { taskOwner } : {}) };
      // The deliberately malformed final owner tests the defensive projection,
      // even when a synthetic/legacy source bypasses the canonical wire codec.
      const edges = [
        { type: "item.started" as const, itemId: asItemId(`item-${index}`), payload: item },
        { type: "item.updated" as const, itemId: asItemId(`item-${index}`), payload: item },
        {
          type: "item.completed" as const,
          itemId: asItemId(`item-${index}`),
          payload: { ...item, status: "completed" as const },
        },
        { type: "task.started" as const, payload: { ...task, taskType: "local_bash" } },
        { type: "task.progress" as const, payload: { ...task, description: "Working" } },
        { type: "task.completed" as const, payload: { ...task, status: "completed" as const } },
      ];
      for (const [edgeIndex, edge] of edges.entries())
        harness.emit({ ...base, ...edge, eventId: asEventId(`owner-${index}-${edgeIndex}`) });
    }
    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some((activity) => activity.id === "owner-4-5"),
    );
    const activities = thread.activities.filter((activity) =>
      String(activity.id).startsWith("owner-"),
    );
    expect(activities).toHaveLength(30);
    for (const [index, owner] of owners.entries()) {
      const group = activities.filter((activity) =>
        String(activity.id).startsWith(`owner-${index}-`),
      );
      expect(group.map((activity) => activity.kind)).toEqual(expectedKinds);
      for (const activity of group) {
        expect(activity.payload).toMatchObject({ nativeWorkRuntimeId: runtimeId });
        expect(activity.payload).not.toHaveProperty("individualTaskControl");
        const payload = activity.payload as Record<string, unknown>;
        if (index === 0 || index === 4) expect(payload).not.toHaveProperty("taskOwner");
        else expect(payload.taskOwner).toEqual(owner?.type === "child" ? child : { type: "root" });
        expect(JSON.stringify(payload.taskOwner ?? null)).not.toContain(
          "private-owner-extra-sentinel",
        );
      }
    }
  });

  it("projects Codex context compaction item lifecycle into visible tool activity", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "item.started",
      eventId: asEventId("evt-compaction-started"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-compacting"),
      itemId: asItemId("item-compaction"),
      payload: {
        itemType: "context_compaction",
        status: "inProgress",
        title: "Context compaction",
      },
    });
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-compaction-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:01.000Z",
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-compacting"),
      itemId: asItemId("item-compaction"),
      payload: {
        itemType: "context_compaction",
        status: "completed",
        title: "Context compaction",
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) => activity.id === "evt-compaction-completed",
      ),
    );
    const started = thread.activities.find(
      (entry: ProviderRuntimeTestActivity) => entry.id === "evt-compaction-started",
    );
    const completed = thread.activities.find(
      (entry: ProviderRuntimeTestActivity) => entry.id === "evt-compaction-completed",
    );

    expect(started?.kind).toBe("tool.started");
    expect(started?.summary).toBe("Context compaction started");
    expect(completed?.kind).toBe("tool.completed");
    expect(completed?.summary).toBe("Context compacted");
    expect(completed?.payload).toMatchObject({ status: "completed" });
  });

  it("retains only source-bound finite compaction evidence with admitted account and runtime metadata", async () => {
    const harness = await createHarness();
    const runtimeId = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000172");
    const accountId = ProviderInstanceId.make("codex");
    const expected = [];
    for (const [index, sourceOwner] of [
      { type: "root" as const },
      { type: "child" as const, id: "private-diagnostic-child" },
    ].entries()) {
      const tracker = makeCodexCompactionDiagnosticsTracker();
      tracker.setRootOpeningRequests({ contextWindow: 800_000, autoCompactTokenLimit: 700_000 });
      const source = {
        sourceId: sourceOwner.type === "child" ? sourceOwner.id : "private-native-root",
        sourceOwner,
        observedAt: "2026-10-15T00:00:00.000Z",
        nativeTurnId: `private-native-turn-${index}`,
      };
      tracker.observeUsage({
        ...source,
        tokenUsage: {
          last: {
            inputTokens: 400_000,
            cachedInputTokens: 300_000,
            outputTokens: 20_000,
            reasoningOutputTokens: 12_000,
            totalTokens: index === 0 ? 420_000 : 120_000,
          },
          total: { totalTokens: 980_000 },
          modelContextWindow: 760_000,
        },
      });
      for (const phase of ["started", "completed"] as const) {
        const diagnostic = tracker.observeCompaction({
          ...source,
          phase,
          nativeItemId: `diagnostic-item-${index}`,
        });
        if (!diagnostic) throw Error("Fixture requires an admitted finite observation");
        expected.push(diagnostic);
        const receivedEvidence = {
          ...diagnostic,
          privateExtra: "private-extra-not-projected",
          sourceOwner: { ...diagnostic.sourceOwner, secret: "private-source-not-projected" },
        };
        harness.emit({
          type: phase === "started" ? "item.started" : "item.completed",
          eventId: asEventId(`diagnostic-activity-${index}-${phase}`),
          provider: ProviderDriverKind.make("codex"),
          providerInstanceId: accountId,
          subagentRuntimeId: runtimeId,
          createdAt: source.observedAt,
          threadId: asThreadId("thread-1"),
          turnId: asTurnId("canonical-parent-turn"),
          itemId: RuntimeItemId.make(`diagnostic-item-${index}`),
          payload: {
            itemType: "context_compaction",
            taskOwner: sourceOwner,
            status: phase === "started" ? "inProgress" : "completed",
            codexCompactionObservation: receivedEvidence,
          },
        });
      }
    }
    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some((activity) => activity.id === "diagnostic-activity-1-completed"),
    );
    const activities = thread.activities.filter((activity) =>
      String(activity.id).startsWith("diagnostic-activity-"),
    );
    expect(activities.map((activity) => activity.kind)).toEqual([
      "tool.started",
      "tool.completed",
      "tool.started",
      "tool.completed",
    ]);
    for (const [index, activity] of activities.entries()) {
      expect(activity.turnId).toBe("canonical-parent-turn");
      expect(activity.payload).toMatchObject({
        nativeWorkRuntimeId: runtimeId,
        nativeWorkProviderInstanceId: accountId,
        codexCompactionObservation: expected[index],
      });
      expect(activity.payload).not.toHaveProperty("individualTaskControl");
      expect(JSON.stringify(activity.payload)).not.toContain("private-extra-not-projected");
      expect(JSON.stringify(activity.payload)).not.toContain("private-source-not-projected");
    }
  });

  it("omits unbound, malformed, legacy and non-compaction diagnostic copies while retaining every ordinary edge", async () => {
    const harness = await createHarness();
    const tracker = makeCodexCompactionDiagnosticsTracker();
    const diagnostic = tracker.observeCompaction({
      sourceId: "native-root",
      sourceOwner: { type: "root" },
      observedAt: "2026-10-15T00:00:00.000Z",
      nativeTurnId: "native-turn",
      nativeItemId: "diagnostic-item",
      phase: "started",
    });
    if (!diagnostic) throw Error("Fixture requires an admitted finite observation");
    const variants: readonly unknown[] = [
      undefined,
      { ...diagnostic, phase: "completed" },
      { ...diagnostic, nativeItemId: "receiver-item" },
      { ...diagnostic, sourceOwner: { type: "child", id: "receiver-child" } },
      { ...diagnostic, version: 2 },
      { ...diagnostic, order: Number.MAX_SAFE_INTEGER + 1 },
    ];
    let getters = 0;
    const count = variants.length + 8;
    for (let index = 0; index < count; index++) {
      const payload = {
        itemType: "context_compaction" as const,
        taskOwner: { type: "root" as const },
        data: { codexCompactionObservation: diagnostic },
      };
      const event: ProviderRuntimeEvent = {
        type: "item.started",
        eventId: asEventId(`diagnostic-omitted-${index}`),
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        subagentRuntimeId: SubagentRuntimeId.make("00000000-0000-4000-8000-000000000173"),
        createdAt: "2026-10-15T00:00:00.000Z",
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("canonical-parent-turn"),
        itemId: RuntimeItemId.make("diagnostic-item"),
        payload,
      };
      if (index < variants.length)
        Object.defineProperty(payload, "codexCompactionObservation", { value: variants[index] });
      else if (index === variants.length)
        Object.defineProperty(payload, "codexCompactionObservation", {
          get() {
            getters++;
            throw Error("Never execute received diagnostic getters");
          },
        });
      else if (index === variants.length + 1)
        Object.setPrototypeOf(payload, { codexCompactionObservation: diagnostic });
      else {
        Object.defineProperty(payload, "codexCompactionObservation", { value: diagnostic });
        if (index === variants.length + 2)
          Object.defineProperty(event, "providerInstanceId", { value: undefined });
        if (index === variants.length + 3)
          Object.defineProperty(event, "subagentRuntimeId", { value: undefined });
        if (index === variants.length + 4)
          Object.defineProperty(payload, "taskOwner", { value: undefined });
        if (index === variants.length + 5)
          Object.defineProperty(payload, "itemType", { value: "command_execution" });
        if (index === variants.length + 6)
          Object.defineProperty(event, "provider", {
            value: ProviderDriverKind.make("claudeAgent"),
          });
        if (index === variants.length + 7)
          Object.defineProperty(event, "type", { value: "item.updated" });
      }
      harness.emit(event);
    }
    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some((activity) => activity.id === `diagnostic-omitted-${count - 1}`),
    );
    const activities = thread.activities.filter((activity) =>
      String(activity.id).startsWith("diagnostic-omitted-"),
    );
    expect(activities).toHaveLength(count);
    for (const activity of activities) {
      expect(activity.payload).not.toHaveProperty("codexCompactionObservation");
      expect(activity.payload).not.toHaveProperty("nativeWorkProviderInstanceId");
      expect(activity.payload).not.toHaveProperty("individualTaskControl");
    }
    expect(getters).toBe(0);
  });

  it.each([
    ["failed", "Context compaction failed"],
    ["declined", "Context compaction interrupted"],
  ] as const)("does not label %s compaction as success", async (status, summary) => {
    const harness = await createHarness();
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-compact-unsuccessful"),
      provider: ProviderDriverKind.make("opencode"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-compacting"),
      itemId: asItemId("item-compaction"),
      payload: { itemType: "context_compaction", status },
    });
    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) => activity.id === "evt-compact-unsuccessful",
      ),
    );
    expect(
      thread.activities.find(
        (activity: ProviderRuntimeTestActivity) => activity.id === "evt-compact-unsuccessful",
      )?.summary,
    ).toBe(summary);
  });

  it("normalizes command execution activities to ran-command summaries", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-command-completed"),
      provider: ProviderDriverKind.make("testProvider"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-command-completed"),
      itemId: asItemId("item-command-completed"),
      payload: {
        itemType: "command_execution",
        status: "completed",
        title: "Ran command",
        detail: "yarn lint",
        data: {
          toolCallId: "tool-command-1",
          kind: "execute",
          command: "yarn lint",
        },
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) => activity.id === "evt-command-completed",
      ),
    );
    const activity = thread.activities.find(
      (entry: ProviderRuntimeTestActivity) => entry.id === "evt-command-completed",
    );
    const payload =
      activity?.payload && typeof activity.payload === "object"
        ? (activity.payload as Record<string, unknown>)
        : undefined;

    expect(activity?.summary).toBe("Ran command");
    expect(payload?.detail).toBe("yarn lint");
  });

  it("uses structured read-file paths when available", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-read-path-completed"),
      provider: ProviderDriverKind.make("testProvider"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-read-path"),
      itemId: asItemId("item-read-path"),
      payload: {
        itemType: "dynamic_tool_call",
        status: "completed",
        title: "Read file",
        detail: "/tmp/app.ts",
        data: {
          toolCallId: "tool-read-path-1",
          kind: "read",
          locations: [{ path: "/tmp/app.ts" }],
        },
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) => activity.id === "evt-read-path-completed",
      ),
    );
    const activity = thread.activities.find(
      (entry: ProviderRuntimeTestActivity) => entry.id === "evt-read-path-completed",
    );
    const payload =
      activity?.payload && typeof activity.payload === "object"
        ? (activity.payload as Record<string, unknown>)
        : undefined;

    expect(activity?.summary).toBe("Read file");
    expect(payload?.detail).toBe("/tmp/app.ts");
  });

  it("projects completed plan items into first-class proposed plans", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "turn.proposed.completed",
      eventId: asEventId("evt-plan-item-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-plan-final"),
      payload: {
        planMarkdown: "## Ship plan\n\n- wire projection\n- render follow-up",
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.proposedPlans.some(
        (proposedPlan: ProviderRuntimeTestProposedPlan) =>
          proposedPlan.id === "plan:thread-1:turn:turn-plan-final",
      ),
    );
    const proposedPlan = thread.proposedPlans.find(
      (entry: ProviderRuntimeTestProposedPlan) => entry.id === "plan:thread-1:turn:turn-plan-final",
    );
    expect(proposedPlan?.planMarkdown).toBe(
      "## Ship plan\n\n- wire projection\n- render follow-up",
    );
  });

  it("marks the source proposed plan implemented only after the target turn starts", async () => {
    const harness = await createHarness();
    const sourceThreadId = asThreadId("thread-plan");
    const targetThreadId = asThreadId("thread-implement");
    const sourceTurnId = asTurnId("turn-plan-source");
    const targetTurnId = asTurnId("turn-plan-implement");
    const createdAt = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-create-plan-source"),
        threadId: sourceThreadId,
        projectId: asProjectId("project-1"),
        title: "Plan Source",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: "plan",
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-plan-source"),
        threadId: sourceThreadId,
        session: {
          threadId: sourceThreadId,
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          updatedAt: createdAt,
          lastError: null,
        },
        createdAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-create-plan-target"),
        threadId: targetThreadId,
        projectId: asProjectId("project-1"),
        title: "Plan Target",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-plan-target"),
        threadId: targetThreadId,
        session: {
          threadId: targetThreadId,
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          updatedAt: createdAt,
          lastError: null,
        },
        createdAt,
      }),
    );
    harness.setProviderSession({
      provider: ProviderDriverKind.make("codex"),
      status: "ready",
      runtimeMode: "approval-required",
      threadId: targetThreadId,
      createdAt,
      updatedAt: createdAt,
      activeTurnId: targetTurnId,
    });

    harness.emit({
      type: "turn.proposed.completed",
      eventId: asEventId("evt-plan-source-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt,
      threadId: sourceThreadId,
      turnId: sourceTurnId,
      payload: {
        planMarkdown: "# Source plan",
      },
    });

    const sourceThreadWithPlan = await waitForThread(
      harness.readModel,
      (thread) =>
        thread.proposedPlans.some(
          (proposedPlan: ProviderRuntimeTestProposedPlan) =>
            proposedPlan.id === "plan:thread-plan:turn:turn-plan-source" &&
            proposedPlan.implementedAt === null,
        ),
      2_000,
      sourceThreadId,
    );
    const sourcePlan = sourceThreadWithPlan.proposedPlans.find(
      (entry: ProviderRuntimeTestProposedPlan) =>
        entry.id === "plan:thread-plan:turn:turn-plan-source",
    );
    expect(sourcePlan).toBeDefined();
    if (!sourcePlan) {
      throw new Error("Expected source plan to exist.");
    }

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-plan-target"),
        threadId: targetThreadId,
        message: {
          messageId: asMessageId("msg-plan-target"),
          role: "user",
          text: "PLEASE IMPLEMENT THIS PLAN:\n# Source plan",
          attachments: [],
        },
        sourceProposedPlan: {
          threadId: sourceThreadId,
          planId: sourcePlan.id,
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );

    const sourceThreadBeforeStart = await waitForThread(
      harness.readModel,
      (thread) =>
        thread.proposedPlans.some(
          (proposedPlan: ProviderRuntimeTestProposedPlan) =>
            proposedPlan.id === sourcePlan.id && proposedPlan.implementedAt === null,
        ),
      2_000,
      sourceThreadId,
    );
    expect(
      sourceThreadBeforeStart.proposedPlans.find((entry) => entry.id === sourcePlan.id),
    ).toMatchObject({
      implementedAt: null,
      implementationThreadId: null,
    });

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-plan-target-started"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: targetThreadId,
      turnId: targetTurnId,
    });

    const sourceThreadAfterStart = await waitForThread(
      harness.readModel,
      (thread) =>
        thread.proposedPlans.some(
          (proposedPlan: ProviderRuntimeTestProposedPlan) =>
            proposedPlan.id === sourcePlan.id &&
            proposedPlan.implementedAt !== null &&
            proposedPlan.implementationThreadId === targetThreadId,
        ),
      2_000,
      sourceThreadId,
    );
    expect(
      sourceThreadAfterStart.proposedPlans.find((entry) => entry.id === sourcePlan.id),
    ).toMatchObject({
      implementationThreadId: "thread-implement",
    });
  });

  it("does not mark the source proposed plan implemented for a rejected turn.started event", async () => {
    const harness = await createHarness();
    const sourceThreadId = asThreadId("thread-plan");
    const targetThreadId = asThreadId("thread-1");
    const sourceTurnId = asTurnId("turn-plan-source");
    const activeTurnId = asTurnId("turn-already-running");
    const staleTurnId = asTurnId("turn-stale-start");
    const createdAt = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-create-plan-source-guarded"),
        threadId: sourceThreadId,
        projectId: asProjectId("project-1"),
        title: "Plan Source",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: "plan",
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-plan-source-guarded"),
        threadId: sourceThreadId,
        session: {
          threadId: sourceThreadId,
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          updatedAt: createdAt,
          lastError: null,
        },
        createdAt,
      }),
    );
    harness.emit({
      type: "turn.proposed.completed",
      eventId: asEventId("evt-plan-source-completed-guarded"),
      provider: ProviderDriverKind.make("codex"),
      createdAt,
      threadId: sourceThreadId,
      turnId: sourceTurnId,
      payload: {
        planMarkdown: "# Source plan",
      },
    });

    const sourceThreadWithPlan = await waitForThread(
      harness.readModel,
      (thread) =>
        thread.proposedPlans.some(
          (proposedPlan: ProviderRuntimeTestProposedPlan) =>
            proposedPlan.id === "plan:thread-plan:turn:turn-plan-source" &&
            proposedPlan.implementedAt === null,
        ),
      2_000,
      sourceThreadId,
    );
    const sourcePlan = sourceThreadWithPlan.proposedPlans.find(
      (entry: ProviderRuntimeTestProposedPlan) =>
        entry.id === "plan:thread-plan:turn:turn-plan-source",
    );
    expect(sourcePlan).toBeDefined();
    if (!sourcePlan) {
      throw new Error("Expected source plan to exist.");
    }

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-plan-target-guarded"),
        threadId: targetThreadId,
        message: {
          messageId: asMessageId("msg-plan-target-guarded"),
          role: "user",
          text: "PLEASE IMPLEMENT THIS PLAN:\n# Source plan",
          attachments: [],
        },
        sourceProposedPlan: {
          threadId: sourceThreadId,
          planId: sourcePlan.id,
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-already-running-guarded"),
        threadId: targetThreadId,
        session: {
          threadId: targetThreadId,
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId,
          updatedAt: createdAt,
          lastError: null,
        },
        createdAt,
      }),
    );

    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" && thread.session?.activeTurnId === activeTurnId,
      2_000,
      targetThreadId,
    );

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-stale-plan-implementation"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: targetThreadId,
      turnId: staleTurnId,
    });

    await harness.drain();

    const readModel = await harness.readModel();
    const sourceThreadAfterRejectedStart = readModel.threads.find(
      (entry) => entry.id === sourceThreadId,
    );
    expect(
      sourceThreadAfterRejectedStart?.proposedPlans.find((entry) => entry.id === sourcePlan.id),
    ).toMatchObject({
      implementedAt: null,
      implementationThreadId: null,
    });

    const targetThreadAfterRejectedStart = readModel.threads.find(
      (entry) => entry.id === targetThreadId,
    );
    expect(targetThreadAfterRejectedStart?.session?.status).toBe("running");
    expect(targetThreadAfterRejectedStart?.session?.activeTurnId).toBe(activeTurnId);
  });

  it("does not mark the source proposed plan implemented for an unrelated turn.started when no thread active turn is tracked", async () => {
    const harness = await createHarness();
    const sourceThreadId = asThreadId("thread-plan");
    const targetThreadId = asThreadId("thread-implement");
    const sourceTurnId = asTurnId("turn-plan-source");
    const expectedTurnId = asTurnId("turn-plan-implement");
    const replayedTurnId = asTurnId("turn-replayed");
    const createdAt = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-create-plan-source-unrelated"),
        threadId: sourceThreadId,
        projectId: asProjectId("project-1"),
        title: "Plan Source",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: "plan",
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-plan-source-unrelated"),
        threadId: sourceThreadId,
        session: {
          threadId: sourceThreadId,
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          updatedAt: createdAt,
          lastError: null,
        },
        createdAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-create-plan-target-unrelated"),
        threadId: targetThreadId,
        projectId: asProjectId("project-1"),
        title: "Plan Target",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-plan-target-unrelated"),
        threadId: targetThreadId,
        session: {
          threadId: targetThreadId,
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          updatedAt: createdAt,
          lastError: null,
        },
        createdAt,
      }),
    );

    harness.emit({
      type: "turn.proposed.completed",
      eventId: asEventId("evt-plan-source-completed-unrelated"),
      provider: ProviderDriverKind.make("codex"),
      createdAt,
      threadId: sourceThreadId,
      turnId: sourceTurnId,
      payload: {
        planMarkdown: "# Source plan",
      },
    });

    const sourceThreadWithPlan = await waitForThread(
      harness.readModel,
      (thread) =>
        thread.proposedPlans.some(
          (proposedPlan: ProviderRuntimeTestProposedPlan) =>
            proposedPlan.id === "plan:thread-plan:turn:turn-plan-source" &&
            proposedPlan.implementedAt === null,
        ),
      2_000,
      sourceThreadId,
    );
    const sourcePlan = sourceThreadWithPlan.proposedPlans.find(
      (entry: ProviderRuntimeTestProposedPlan) =>
        entry.id === "plan:thread-plan:turn:turn-plan-source",
    );
    expect(sourcePlan).toBeDefined();
    if (!sourcePlan) {
      throw new Error("Expected source plan to exist.");
    }

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-plan-target-unrelated"),
        threadId: targetThreadId,
        message: {
          messageId: asMessageId("msg-plan-target-unrelated"),
          role: "user",
          text: "PLEASE IMPLEMENT THIS PLAN:\n# Source plan",
          attachments: [],
        },
        sourceProposedPlan: {
          threadId: sourceThreadId,
          planId: sourcePlan.id,
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );

    harness.setProviderSession({
      provider: ProviderDriverKind.make("codex"),
      status: "running",
      runtimeMode: "approval-required",
      threadId: targetThreadId,
      createdAt,
      updatedAt: createdAt,
      activeTurnId: expectedTurnId,
    });

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-unrelated-plan-implementation"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: targetThreadId,
      turnId: replayedTurnId,
    });

    await harness.drain();

    const readModel = await harness.readModel();
    const sourceThreadAfterUnrelatedStart = readModel.threads.find(
      (entry) => entry.id === sourceThreadId,
    );
    expect(
      sourceThreadAfterUnrelatedStart?.proposedPlans.find((entry) => entry.id === sourcePlan.id),
    ).toMatchObject({
      implementedAt: null,
      implementationThreadId: null,
    });
  });

  it("finalizes buffered proposed-plan deltas into a first-class proposed plan on turn completion", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-plan-buffer"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-plan-buffer"),
    });

    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" && thread.session?.activeTurnId === "turn-plan-buffer",
    );

    harness.emit({
      type: "turn.proposed.delta",
      eventId: asEventId("evt-plan-delta-1"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-plan-buffer"),
      payload: {
        delta: "## Buffered plan\n\n- first",
      },
    });
    harness.emit({
      type: "turn.proposed.delta",
      eventId: asEventId("evt-plan-delta-2"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-plan-buffer"),
      payload: {
        delta: "\n- second",
      },
    });
    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-turn-completed-plan-buffer"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-plan-buffer"),
      payload: {
        state: "completed",
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.proposedPlans.some(
        (proposedPlan: ProviderRuntimeTestProposedPlan) =>
          proposedPlan.id === "plan:thread-1:turn:turn-plan-buffer",
      ),
    );
    const proposedPlan = thread.proposedPlans.find(
      (entry: ProviderRuntimeTestProposedPlan) =>
        entry.id === "plan:thread-1:turn:turn-plan-buffer",
    );
    expect(proposedPlan?.planMarkdown).toBe("## Buffered plan\n\n- first\n- second");
  });

  it("buffers assistant deltas when assistant streaming is disabled", async () => {
    const harness = await createHarness({ serverSettings: { enableAssistantStreaming: false } });
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-buffered"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffered"),
    });
    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" && thread.session?.activeTurnId === "turn-buffered",
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-buffered"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffered"),
      itemId: asItemId("item-buffered"),
      payload: {
        streamKind: "assistant_text",
        delta: "buffer me",
      },
    });

    await harness.drain();
    const midReadModel = await harness.readModel();
    const midThread = midReadModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(
      midThread?.messages.some(
        (message: ProviderRuntimeTestMessage) => message.id === "assistant:item-buffered",
      ),
    ).toBe(false);

    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-message-completed-buffered"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffered"),
      itemId: asItemId("item-buffered"),
      payload: {
        itemType: "assistant_message",
        status: "completed",
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-buffered" && !message.streaming,
      ),
    );
    const message = thread.messages.find(
      (entry: ProviderRuntimeTestMessage) => entry.id === "assistant:item-buffered",
    );
    expect(message?.text).toBe("buffer me");
    expect(message?.streaming).toBe(false);
  });

  it("flushes buffered assistant text at interactive request boundaries", async () => {
    const cases = [
      {
        name: "approval request",
        suffix: "request-flush",
        text: "visible before approval",
        boundary: (now: string) => ({
          type: "request.opened" as const,
          eventId: asEventId("evt-request-opened-buffered-request-flush"),
          provider: ProviderDriverKind.make("codex"),
          createdAt: now,
          threadId: asThreadId("thread-1"),
          turnId: asTurnId("turn-buffered-request-flush"),
          requestId: ApprovalRequestId.make("req-buffered-request-flush"),
          payload: { requestType: "command_execution_approval" as const, detail: "pwd" },
        }),
      },
      {
        name: "user input request",
        suffix: "user-input-flush",
        text: "visible before user input",
        boundary: (now: string) => ({
          type: "user-input.requested" as const,
          eventId: asEventId("evt-user-input-requested-buffered-user-input-flush"),
          provider: ProviderDriverKind.make("codex"),
          createdAt: now,
          threadId: asThreadId("thread-1"),
          turnId: asTurnId("turn-buffered-user-input-flush"),
          requestId: ApprovalRequestId.make("req-buffered-user-input-flush"),
          payload: {
            questions: [
              {
                id: "choice",
                header: "Choice",
                question: "Pick one",
                options: [{ label: "A", description: "Option A" }],
              },
            ],
          },
        }),
      },
    ];

    for (const testCase of cases) {
      const harness = await createHarness({ serverSettings: { enableAssistantStreaming: false } });
      const now = "2026-01-01T00:00:00.000Z";
      const turnId = `turn-buffered-${testCase.suffix}`;
      const itemId = `item-buffered-${testCase.suffix}`;

      harness.emit({
        type: "turn.started",
        eventId: asEventId(`evt-turn-started-buffered-${testCase.suffix}`),
        provider: ProviderDriverKind.make("codex"),
        createdAt: now,
        threadId: asThreadId("thread-1"),
        turnId: asTurnId(turnId),
      });
      await waitForThread(
        harness.readModel,
        (thread) => thread.session?.status === "running" && thread.session?.activeTurnId === turnId,
      );

      harness.emit({
        type: "content.delta",
        eventId: asEventId(`evt-message-delta-buffered-${testCase.suffix}`),
        provider: ProviderDriverKind.make("codex"),
        createdAt: now,
        threadId: asThreadId("thread-1"),
        turnId: asTurnId(turnId),
        itemId: asItemId(itemId),
        payload: { streamKind: "assistant_text", delta: testCase.text },
      });
      harness.emit(testCase.boundary(now));

      const messageId = `assistant:${itemId}`;
      const thread = await waitForThread(harness.readModel, (entry) =>
        entry.messages.some(
          (message: ProviderRuntimeTestMessage) =>
            message.id === messageId && !message.streaming && message.text === testCase.text,
        ),
      );
      const message = thread.messages.find(
        (entry: ProviderRuntimeTestMessage) => entry.id === messageId,
      );
      expect(message?.streaming, testCase.name).toBe(false);
    }
  });

  it("does not create assistant segments for whitespace-only buffered text at approval boundaries", async () => {
    const harness = await createHarness({ serverSettings: { enableAssistantStreaming: false } });
    const startedAt = "2026-03-28T06:28:00.000Z";
    const pausedAt = "2026-03-28T06:28:01.000Z";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-buffered-whitespace-request"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: startedAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffered-whitespace-request"),
    });
    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" &&
        thread.session?.activeTurnId === "turn-buffered-whitespace-request",
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-buffered-whitespace-request"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: startedAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffered-whitespace-request"),
      itemId: asItemId("item-buffered-whitespace-request"),
      payload: {
        streamKind: "assistant_text",
        delta: "\n\n\n",
      },
    });
    harness.emit({
      type: "request.opened",
      eventId: asEventId("evt-request-opened-buffered-whitespace-request"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: pausedAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffered-whitespace-request"),
      requestId: ApprovalRequestId.make("req-buffered-whitespace-request"),
      payload: {
        requestType: "command_execution_approval",
        detail: "pwd",
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) => activity.kind === "approval.requested",
      ),
    );
    expect(
      thread.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-buffered-whitespace-request",
      ),
    ).toBe(false);
  });

  it("starts a new buffered assistant message segment after approval and completes without duplication", async () => {
    const harness = await createHarness({ serverSettings: { enableAssistantStreaming: false } });
    const startedAt = "2026-03-28T06:07:00.000Z";
    const pausedAt = "2026-03-28T06:07:01.000Z";
    const resumedAt = "2026-03-28T06:07:02.000Z";
    const completedAt = "2026-03-28T06:07:03.000Z";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-buffered-request-append"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: startedAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffered-request-append"),
    });
    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" &&
        thread.session?.activeTurnId === "turn-buffered-request-append",
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-buffered-request-append-initial"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: startedAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffered-request-append"),
      itemId: asItemId("item-buffered-request-append"),
      payload: {
        streamKind: "assistant_text",
        delta: "first half",
      },
    });
    harness.emit({
      type: "request.opened",
      eventId: asEventId("evt-request-opened-buffered-request-append"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: pausedAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffered-request-append"),
      requestId: ApprovalRequestId.make("req-buffered-request-append"),
      payload: {
        requestType: "command_execution_approval",
        detail: "pwd",
      },
    });

    await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-buffered-request-append" &&
          !message.streaming &&
          message.text === "first half",
      ),
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-buffered-request-append-followup"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: resumedAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffered-request-append"),
      itemId: asItemId("item-buffered-request-append"),
      payload: {
        streamKind: "assistant_text",
        delta: " second half",
      },
    });
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-message-completed-buffered-request-append"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: completedAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffered-request-append"),
      itemId: asItemId("item-buffered-request-append"),
      payload: {
        itemType: "assistant_message",
        status: "completed",
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-buffered-request-append:segment:1" &&
          !message.streaming &&
          message.text === " second half",
      ),
    );
    const firstMessage = thread.messages.find(
      (entry: ProviderRuntimeTestMessage) => entry.id === "assistant:item-buffered-request-append",
    );
    const resumedMessage = thread.messages.find(
      (entry: ProviderRuntimeTestMessage) =>
        entry.id === "assistant:item-buffered-request-append:segment:1",
    );
    expect(firstMessage?.text).toBe("first half");
    expect(firstMessage?.streaming).toBe(false);
    expect(resumedMessage?.text).toBe(" second half");
    expect(resumedMessage?.streaming).toBe(false);

    const events = await Effect.runPromise(
      Stream.runCollect(harness.engine.readEvents(0)).pipe(
        Effect.map((chunk) => Array.from(chunk)),
      ),
    );
    const assistantEvents = events.filter(
      (event): event is Extract<(typeof events)[number], { type: "thread.message-sent" }> =>
        event.type === "thread.message-sent" &&
        event.payload.messageId.startsWith("assistant:item-buffered-request-append"),
    );
    expect(assistantEvents).toHaveLength(4);
    expect(assistantEvents[0]?.payload.streaming).toBe(true);
    expect(assistantEvents[0]?.payload.text).toBe("first half");
    expect(assistantEvents[1]?.payload.streaming).toBe(false);
    expect(assistantEvents[1]?.payload.text).toBe("");
    expect(assistantEvents[2]?.payload.messageId).toBe(
      "assistant:item-buffered-request-append:segment:1",
    );
    expect(assistantEvents[2]?.payload.streaming).toBe(true);
    expect(assistantEvents[2]?.payload.text).toBe(" second half");
    expect(assistantEvents[3]?.payload.messageId).toBe(
      "assistant:item-buffered-request-append:segment:1",
    );
    expect(assistantEvents[3]?.payload.streaming).toBe(false);
    expect(assistantEvents[3]?.payload.text).toBe("");
  });

  it("starts a new streaming assistant message segment after approval", async () => {
    const harness = await createHarness({ serverSettings: { enableAssistantStreaming: true } });
    const startedAt = "2026-03-28T07:00:00.000Z";
    const pausedAt = "2026-03-28T07:00:01.000Z";
    const resumedAt = "2026-03-28T07:00:02.000Z";
    const completedAt = "2026-03-28T07:00:03.000Z";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-streaming-request-segment"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: startedAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-streaming-request-segment"),
    });
    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" &&
        thread.session?.activeTurnId === "turn-streaming-request-segment",
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-streaming-request-segment-initial"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: startedAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-streaming-request-segment"),
      itemId: asItemId("item-streaming-request-segment"),
      payload: {
        streamKind: "assistant_text",
        delta: "before approval",
      },
    });
    harness.emit({
      type: "request.opened",
      eventId: asEventId("evt-request-opened-streaming-request-segment"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: pausedAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-streaming-request-segment"),
      requestId: ApprovalRequestId.make("req-streaming-request-segment"),
      payload: {
        requestType: "command_execution_approval",
        detail: "pwd",
      },
    });

    await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-streaming-request-segment" &&
          !message.streaming &&
          message.text === "before approval",
      ),
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-streaming-request-segment-followup"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: resumedAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-streaming-request-segment"),
      itemId: asItemId("item-streaming-request-segment"),
      payload: {
        streamKind: "assistant_text",
        delta: " after approval",
      },
    });
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-message-completed-streaming-request-segment"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: completedAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-streaming-request-segment"),
      itemId: asItemId("item-streaming-request-segment"),
      payload: {
        itemType: "assistant_message",
        status: "completed",
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-streaming-request-segment:segment:1" &&
          !message.streaming &&
          message.text === " after approval",
      ),
    );
    expect(
      thread.messages.find(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-streaming-request-segment",
      )?.text,
    ).toBe("before approval");
    expect(
      thread.messages.find(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-streaming-request-segment:segment:1",
      )?.text,
    ).toBe(" after approval");
  });

  it("streams assistant deltas when thread.turn.start requests streaming mode", async () => {
    const harness = await createHarness({ serverSettings: { enableAssistantStreaming: true } });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-streaming-mode"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("message-streaming-mode"),
          role: "user",
          text: "stream please",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await harness.drain();

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-streaming-mode"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-streaming-mode"),
    });
    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" &&
        thread.session?.activeTurnId === "turn-streaming-mode",
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-streaming-mode"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-streaming-mode"),
      itemId: asItemId("item-streaming-mode"),
      payload: {
        streamKind: "assistant_text",
        delta: "hello live",
      },
    });

    const liveThread = await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-streaming-mode" &&
          message.streaming &&
          message.text === "hello live",
      ),
    );
    const liveMessage = liveThread.messages.find(
      (entry: ProviderRuntimeTestMessage) => entry.id === "assistant:item-streaming-mode",
    );
    expect(liveMessage?.streaming).toBe(true);

    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-message-completed-streaming-mode"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-streaming-mode"),
      itemId: asItemId("item-streaming-mode"),
      payload: {
        itemType: "assistant_message",
        status: "completed",
        detail: "hello live",
      },
    });

    const finalThread = await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-streaming-mode" && !message.streaming,
      ),
    );
    const finalMessage = finalThread.messages.find(
      (entry: ProviderRuntimeTestMessage) => entry.id === "assistant:item-streaming-mode",
    );
    expect(finalMessage?.text).toBe("hello live");
    expect(finalMessage?.streaming).toBe(false);
  });

  it.each([true, false])(
    "preserves standalone whitespace/number deltas through streaming=%s and exact completion",
    async (enableAssistantStreaming) => {
      const harness = await createHarness({ serverSettings: { enableAssistantStreaming } });
      const now = "2026-01-01T00:00:00.000Z";
      const turnId = asTurnId("turn-numeric-whitespace");
      const itemId = asItemId("item-numeric-whitespace");
      const deltas = [
        "record",
        " ",
        "0",
        "87",
        " and",
        " ",
        "2",
        "7",
        " from",
        " ",
        "0",
        "78",
        ".",
        " Code: `record087`; URL: https://example.test/from078",
      ];
      const expected = deltas.join("");
      harness.emit({
        type: "turn.started",
        eventId: asEventId("numeric-whitespace-started"),
        provider: ProviderDriverKind.make("codex"),
        createdAt: now,
        threadId: asThreadId("thread-1"),
        turnId,
      });
      await waitForThread(harness.readModel, (thread) => thread.session?.activeTurnId === turnId);
      for (const [index, delta] of deltas.entries()) {
        harness.emit({
          type: "content.delta",
          eventId: asEventId(`numeric-whitespace-delta-${index}`),
          provider: ProviderDriverKind.make("codex"),
          createdAt: now,
          threadId: asThreadId("thread-1"),
          turnId,
          itemId,
          payload: { streamKind: "assistant_text", delta },
        });
      }
      await harness.drain();
      // The canonical completion includes every observed space. It is admitted
      // through the normal exact-prefix commitment, not a prose-spacing repair.
      harness.emit({
        type: "item.completed",
        eventId: asEventId("numeric-whitespace-completed"),
        provider: ProviderDriverKind.make("codex"),
        createdAt: now,
        threadId: asThreadId("thread-1"),
        turnId,
        itemId,
        payload: { itemType: "assistant_message", status: "completed", detail: expected },
      });
      const thread = await waitForThread(harness.readModel, (entry) =>
        entry.messages.some(
          (message) => message.id === "assistant:item-numeric-whitespace" && !message.streaming,
        ),
      );
      expect(
        thread.messages.find((message) => message.id === "assistant:item-numeric-whitespace")?.text,
      ).toBe(expected);
      const events = await Effect.runPromise(Stream.runCollect(harness.engine.readEvents(0)));
      const appendText = Array.from(events)
        .filter(
          (event): event is Extract<typeof event, { type: "thread.message-sent" }> =>
            event.type === "thread.message-sent" &&
            event.payload.messageId === "assistant:item-numeric-whitespace" &&
            event.payload.streaming,
        )
        .map((event) => event.payload.text)
        .join("");
      expect(appendText).toBe(expected);
    },
  );

  it("coalesces streaming assistant deltas after the first visible bytes", async () => {
    const harness = await createHarness({ serverSettings: { enableAssistantStreaming: true } });
    const now = "2026-01-01T00:00:00.000Z";
    const turnId = asTurnId("turn-streaming-coalesce");
    const itemId = asItemId("item-streaming-coalesce");

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-streaming-coalesce-started"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
    });
    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" &&
        thread.session?.activeTurnId === "turn-streaming-coalesce",
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-streaming-coalesce-first"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
      itemId,
      payload: {
        streamKind: "assistant_text",
        delta: "first",
      },
    });
    await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-streaming-coalesce" &&
          message.streaming &&
          message.text === "first",
      ),
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-streaming-coalesce-buffered"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
      itemId,
      payload: {
        streamKind: "assistant_text",
        delta: " buffered",
      },
    });
    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-streaming-coalesce-buffered-more"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
      itemId,
      payload: {
        streamKind: "assistant_text",
        delta: " more",
      },
    });
    await harness.drain();
    const beforeCompletion = (await harness.readModel()).threads.find(
      (entry) => entry.id === "thread-1",
    );
    expect(
      beforeCompletion?.messages.find(
        (message: ProviderRuntimeTestMessage) => message.id === "assistant:item-streaming-coalesce",
      )?.text,
    ).toBe("first");

    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-streaming-coalesce-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId,
      itemId,
      payload: {
        itemType: "assistant_message",
        status: "completed",
      },
    });

    const finalThread = await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-streaming-coalesce" && !message.streaming,
      ),
    );
    const finalMessage = finalThread.messages.find(
      (message: ProviderRuntimeTestMessage) => message.id === "assistant:item-streaming-coalesce",
    );
    expect(finalMessage?.text).toBe("first buffered more");
    expect(finalMessage?.streaming).toBe(false);

    const events = await Effect.runPromise(
      Stream.runCollect(harness.engine.readEvents(0)).pipe(
        Effect.map((chunk) => Array.from(chunk)),
      ),
    );
    const assistantEvents = events.filter(
      (event): event is Extract<(typeof events)[number], { type: "thread.message-sent" }> =>
        event.type === "thread.message-sent" &&
        event.payload.messageId === "assistant:item-streaming-coalesce",
    );
    expect(assistantEvents.map((event) => [event.payload.streaming, event.payload.text])).toEqual([
      [true, "first"],
      [true, " buffered more"],
      [false, ""],
    ]);
  });

  it("flushes a short final Markdown suffix before turn completion closes the stream", async () => {
    const harness = await createHarness({ serverSettings: { enableAssistantStreaming: true } });
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = asThreadId("thread-1");
    const turnId = asTurnId("turn-grok-final-fence");
    const itemId = asItemId("item-grok-final-fence");
    const prefix = "The site is running at **http://127.0.0.1:5173**.\n\n```bash\nnpm run dev\n";
    const suffix = "```";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-grok-final-fence-started"),
      provider: ProviderDriverKind.make("grok"),
      createdAt: now,
      threadId,
      turnId,
    });
    await waitForThread(
      harness.readModel,
      (thread) => thread.session?.status === "running" && thread.session.activeTurnId === turnId,
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-grok-final-fence-prefix"),
      provider: ProviderDriverKind.make("grok"),
      createdAt: now,
      threadId,
      turnId,
      itemId,
      payload: {
        streamKind: "assistant_text",
        delta: prefix,
      },
    });
    await waitForThread(harness.readModel, (thread) =>
      thread.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-grok-final-fence" && message.text === prefix,
      ),
    );

    // Grok can resolve session/prompt without a separate final assistant-item
    // notification. This short closing fence remains inside the ingestion
    // coalescer until the terminal event forces it across the durable boundary.
    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-grok-final-fence-suffix"),
      provider: ProviderDriverKind.make("grok"),
      createdAt: now,
      threadId,
      turnId,
      itemId,
      payload: {
        streamKind: "assistant_text",
        delta: suffix,
      },
    });
    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-grok-final-fence-completed"),
      provider: ProviderDriverKind.make("grok"),
      createdAt: now,
      threadId,
      turnId,
      payload: {
        state: "completed",
      },
    });

    const thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.session?.status === "ready" &&
        entry.messages.some(
          (message: ProviderRuntimeTestMessage) =>
            message.id === "assistant:item-grok-final-fence" && !message.streaming,
        ),
    );
    const message = thread.messages.find(
      (entry: ProviderRuntimeTestMessage) => entry.id === "assistant:item-grok-final-fence",
    );
    expect(message?.text).toBe(`${prefix}${suffix}`);
    expect(message?.streaming).toBe(false);

    const events = await Effect.runPromise(
      Stream.runCollect(harness.engine.readEvents(0)).pipe(
        Effect.map((chunk) => Array.from(chunk)),
      ),
    );
    const suffixSequence = events.find(
      (event) =>
        event.type === "thread.message-sent" &&
        event.payload.messageId === "assistant:item-grok-final-fence" &&
        event.payload.streaming &&
        event.payload.text === suffix,
    )?.sequence;
    const terminalSessionSequence = events.findLast(
      (event) =>
        event.type === "thread.session-set" &&
        event.payload.threadId === threadId &&
        event.payload.session.status === "ready",
    )?.sequence;
    expect(suffixSequence).toBeDefined();
    expect(terminalSessionSequence).toBeDefined();
    expect(suffixSequence!).toBeLessThan(terminalSessionSequence!);
  });

  it("spills oversized buffered deltas and still finalizes full assistant text", async () => {
    const harness = await createHarness({ serverSettings: { enableAssistantStreaming: false } });
    const now = "2026-01-01T00:00:00.000Z";
    const oversizedText = "x".repeat(40_000);

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-buffer-spill"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffer-spill"),
    });
    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" &&
        thread.session?.activeTurnId === "turn-buffer-spill",
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-buffer-spill"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffer-spill"),
      itemId: asItemId("item-buffer-spill"),
      payload: {
        streamKind: "assistant_text",
        delta: oversizedText,
      },
    });
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-message-completed-buffer-spill"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffer-spill"),
      itemId: asItemId("item-buffer-spill"),
      payload: {
        itemType: "assistant_message",
        status: "completed",
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-buffer-spill" && !message.streaming,
      ),
    );
    const message = thread.messages.find(
      (entry: ProviderRuntimeTestMessage) => entry.id === "assistant:item-buffer-spill",
    );
    expect(message?.text.length).toBe(oversizedText.length);
    expect(message?.text).toBe(oversizedText);
    expect(message?.streaming).toBe(false);
  });

  it("does not duplicate assistant completion when item.completed is followed by turn.completed", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-for-complete-dedup"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-complete-dedup"),
    });

    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" &&
        thread.session?.activeTurnId === "turn-complete-dedup",
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-for-complete-dedup"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-complete-dedup"),
      itemId: asItemId("item-complete-dedup"),
      payload: {
        streamKind: "assistant_text",
        delta: "done",
      },
    });
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-message-completed-for-complete-dedup"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-complete-dedup"),
      itemId: asItemId("item-complete-dedup"),
      payload: {
        itemType: "assistant_message",
        status: "completed",
      },
    });
    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-turn-completed-for-complete-dedup"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-complete-dedup"),
      payload: {
        state: "completed",
      },
    });

    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "ready" &&
        thread.session?.activeTurnId === null &&
        thread.messages.some(
          (message: ProviderRuntimeTestMessage) =>
            message.id === "assistant:item-complete-dedup" && !message.streaming,
        ),
    );

    const events = await Effect.runPromise(
      Stream.runCollect(harness.engine.readEvents(0)).pipe(
        Effect.map((chunk) => Array.from(chunk)),
      ),
    );
    const completionEvents = events.filter((event) => {
      if (event.type !== "thread.message-sent") {
        return false;
      }
      return (
        event.payload.messageId === "assistant:item-complete-dedup" &&
        event.payload.streaming === false
      );
    });
    expect(completionEvents).toHaveLength(1);
  });

  it("finalizes assistant output without closing the active provider turn", async () => {
    const harness = await createHarness();
    const turnId = asTurnId("turn-provider-idle");

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-provider-idle"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: asThreadId("thread-1"),
      turnId,
    });

    await waitForThread(
      harness.readModel,
      (thread) => thread.latestTurn?.state === "running" && thread.session?.status === "running",
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-assistant-delta-provider-idle"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:01.000Z",
      threadId: asThreadId("thread-1"),
      turnId,
      itemId: asItemId("item-provider-idle"),
      payload: {
        streamKind: "assistant_text",
        delta: "I am still working.",
      },
    });

    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-assistant-completed-provider-idle"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:02.000Z",
      threadId: asThreadId("thread-1"),
      turnId,
      itemId: asItemId("item-provider-idle"),
      payload: {
        itemType: "assistant_message",
        status: "completed",
      },
    });

    const finalizedOutput = await waitForThread(
      harness.readModel,
      (thread) =>
        thread.latestTurn?.turnId === turnId &&
        thread.latestTurn.state === "running" &&
        thread.latestTurn.completedAt === null &&
        thread.session?.status === "running" &&
        thread.session.activeTurnId === turnId &&
        thread.messages.some(
          (message: ProviderRuntimeTestMessage) =>
            message.id === "assistant:item-provider-idle" && !message.streaming,
        ),
    );
    expect(finalizedOutput.latestTurn?.state).toBe("running");
    expect(finalizedOutput.session?.status).toBe("running");

    harness.emit({
      type: "thread.state.changed",
      eventId: asEventId("evt-thread-idle-provider-idle"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:03.000Z",
      threadId: asThreadId("thread-1"),
      payload: {
        state: "idle",
      },
    });

    const runningAfterIdle = await waitForThread(
      harness.readModel,
      (thread) =>
        thread.latestTurn?.turnId === turnId &&
        thread.latestTurn.state === "running" &&
        thread.latestTurn.completedAt === null &&
        thread.session?.status === "running" &&
        thread.session.activeTurnId === turnId,
    );
    expect(runningAfterIdle.session?.status).toBe("running");

    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-turn-completed-provider-idle"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:04.000Z",
      threadId: asThreadId("thread-1"),
      turnId,
      payload: {
        state: "completed",
      },
    });

    const completed = await waitForThread(
      harness.readModel,
      (thread) =>
        thread.latestTurn?.turnId === turnId &&
        thread.latestTurn.state === "completed" &&
        thread.latestTurn.completedAt === "2026-01-01T00:00:04.000Z" &&
        thread.session?.status === "ready",
    );
    expect(completed.latestTurn?.state).toBe("completed");
  });

  it("keeps a running turn open when provider diff metadata arrives before turn completion", async () => {
    const harness = await createHarness();
    const turnId = asTurnId("turn-provider-diff-midturn");

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-provider-diff-midturn"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: asThreadId("thread-1"),
      turnId,
    });

    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.latestTurn?.state === "running" &&
        thread.latestTurn.completedAt === null &&
        thread.session?.status === "running",
    );

    harness.emit({
      type: "turn.diff.updated",
      eventId: asEventId("evt-turn-diff-provider-diff-midturn"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:02.000Z",
      threadId: asThreadId("thread-1"),
      turnId,
      itemId: asItemId("item-provider-diff-midturn"),
      payload: {
        unifiedDiff: "diff --git a/file.txt b/file.txt\n+hello\n",
      },
    });

    const stillRunning = await waitForThread(
      harness.readModel,
      (thread) =>
        thread.latestTurn?.turnId === turnId &&
        thread.latestTurn.state === "running" &&
        thread.latestTurn.completedAt === null &&
        thread.session?.status === "running" &&
        thread.session.activeTurnId === turnId,
    );

    expect(stillRunning.latestTurn?.state).toBe("running");
    expect(stillRunning.latestTurn?.completedAt).toBeNull();
  });

  it("preserves completed latest turn state when same-turn provider content arrives late", async () => {
    const harness = await createHarness();
    const turnId = asTurnId("turn-provider-work-after-completed");

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-work-after-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: asThreadId("thread-1"),
      turnId,
    });
    await waitForThread(
      harness.readModel,
      (thread) => thread.latestTurn?.state === "running" && thread.session?.status === "running",
    );

    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-turn-completed-work-after-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:02.000Z",
      threadId: asThreadId("thread-1"),
      turnId,
      payload: {
        state: "completed",
      },
    });
    await waitForThread(
      harness.readModel,
      (thread) => thread.latestTurn?.state === "completed" && thread.session?.status === "ready",
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-content-after-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:03.000Z",
      threadId: asThreadId("thread-1"),
      turnId,
      itemId: asItemId("item-after-completed"),
      payload: {
        streamKind: "assistant_text",
        delta: "Still working.",
      },
    });

    await harness.drain();
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === asThreadId("thread-1"));

    expect(thread?.latestTurn?.turnId).toBe(turnId);
    expect(thread?.latestTurn?.state).toBe("completed");
    expect(thread?.latestTurn?.completedAt).not.toBeNull();
    expect(thread?.session?.status).toBe("ready");
    expect(thread?.session?.activeTurnId).toBeNull();
    expect(
      thread?.messages.some(
        (message: ProviderRuntimeTestMessage) => message.id === "assistant:item-after-completed",
      ),
    ).toBe(true);
  });

  it("reopens active turn state when provider content arrives after a stale idle transition", async () => {
    const harness = await createHarness();
    const turnId = asTurnId("turn-reopen-after-idle");

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-reopen-after-idle"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: asThreadId("thread-1"),
      turnId,
    });

    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.latestTurn?.state === "running" &&
        thread.session?.status === "running" &&
        thread.session.activeTurnId === turnId,
    );

    harness.emit({
      type: "thread.state.changed",
      eventId: asEventId("evt-thread-idle-reopen-after-idle"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:01.000Z",
      threadId: asThreadId("thread-1"),
      payload: {
        state: "idle",
      },
    });

    await waitForThread(
      harness.readModel,
      (thread) => thread.session?.status === "running" && thread.session.activeTurnId === turnId,
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-content-reopen-after-idle"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:02.000Z",
      threadId: asThreadId("thread-1"),
      turnId,
      itemId: asItemId("item-reopen-after-idle"),
      payload: {
        streamKind: "assistant_text",
        delta: "Still streaming.",
      },
    });

    const reopened = await waitForThread(
      harness.readModel,
      (thread) =>
        thread.latestTurn?.turnId === turnId &&
        thread.latestTurn.state === "running" &&
        thread.latestTurn.completedAt === null &&
        thread.session?.status === "running" &&
        thread.session.activeTurnId === turnId,
    );
    expect(reopened.session?.status).toBe("running");
    expect(reopened.latestTurn?.state).toBe("running");
  });

  it("maps canonical request events into approval activities with requestKind", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "request.opened",
      eventId: asEventId("evt-request-opened"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      requestId: ApprovalRequestId.make("req-open"),
      payload: {
        requestType: "command_execution_approval",
        detail: "pwd",
        defaultToNo: true,
        suppressAlwaysAllowRule: true,
      },
    });

    harness.emit({
      type: "request.resolved",
      eventId: asEventId("evt-request-resolved"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      requestId: ApprovalRequestId.make("req-open"),
      payload: {
        requestType: "command_execution_approval",
        decision: "accept",
      },
    });

    harness.emit({
      type: "request.opened",
      eventId: asEventId("evt-terminal-input-request-opened"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      requestId: ApprovalRequestId.make("req-terminal-input"),
      payload: {
        requestType: "terminal_input_approval",
        detail: "Allow input to the running terminal",
      },
    });

    harness.emit({
      type: "request.resolved",
      eventId: asEventId("evt-terminal-input-request-resolved"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      requestId: ApprovalRequestId.make("req-terminal-input"),
      payload: {
        requestType: "terminal_input_approval",
        decision: "accept",
      },
    });

    await waitForThread(
      harness.readModel,
      (entry) =>
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) =>
            activity.id === "evt-terminal-input-request-opened",
        ) &&
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) =>
            activity.id === "evt-terminal-input-request-resolved",
        ),
    );

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread).toBeDefined();

    const requested = thread?.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "evt-request-opened",
    );
    const requestedPayload =
      requested?.payload && typeof requested.payload === "object"
        ? (requested.payload as Record<string, unknown>)
        : undefined;
    expect(requestedPayload?.requestKind).toBe("command");
    expect(requestedPayload?.requestType).toBe("command_execution_approval");
    expect(requestedPayload?.defaultToNo).toBe(true);
    expect(requestedPayload?.suppressAlwaysAllowRule).toBe(true);

    const resolved = thread?.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "evt-request-resolved",
    );
    const resolvedPayload =
      resolved?.payload && typeof resolved.payload === "object"
        ? (resolved.payload as Record<string, unknown>)
        : undefined;
    expect(resolvedPayload?.requestKind).toBe("command");
    expect(resolvedPayload?.requestType).toBe("command_execution_approval");

    const terminalInputRequested = thread?.activities.find(
      (activity: ProviderRuntimeTestActivity) =>
        activity.id === "evt-terminal-input-request-opened",
    );
    const terminalInputRequestedPayload =
      terminalInputRequested?.payload && typeof terminalInputRequested.payload === "object"
        ? (terminalInputRequested.payload as Record<string, unknown>)
        : undefined;
    expect(terminalInputRequested?.summary).toBe("Terminal input approval requested");
    expect(terminalInputRequestedPayload?.requestKind).toBe("terminal-input");
    expect(terminalInputRequestedPayload?.requestType).toBe("terminal_input_approval");

    const terminalInputResolved = thread?.activities.find(
      (activity: ProviderRuntimeTestActivity) =>
        activity.id === "evt-terminal-input-request-resolved",
    );
    const terminalInputResolvedPayload =
      terminalInputResolved?.payload && typeof terminalInputResolved.payload === "object"
        ? (terminalInputResolved.payload as Record<string, unknown>)
        : undefined;
    expect(terminalInputResolvedPayload?.requestKind).toBe("terminal-input");
    expect(terminalInputResolvedPayload?.requestType).toBe("terminal_input_approval");
  });

  describe("verified runtime ownership loss", () => {
    const threadId = asThreadId("thread-1");
    const instanceId = ProviderInstanceId.make("codex");
    const provider = ProviderDriverKind.make("codex");
    const startedAt = "2026-01-01T00:00:01.000Z";
    const lostAt = "2026-01-01T00:00:04.000Z";
    const lossEvent = (
      turnId: TurnId,
      eventId = asEventId("evt-owned-runtime-lost"),
    ): ProviderRuntimeEvent => ({
      type: "session.exited",
      eventId,
      provider,
      providerInstanceId: instanceId,
      threadId,
      turnId,
      createdAt: lostAt,
      payload: { reason: PROVIDER_RUNTIME_OWNERSHIP_LOST_REASON },
    });
    async function startActiveTurn(
      harness: Awaited<ReturnType<typeof createHarness>>,
      turnId: TurnId,
      createdAt = startedAt,
    ) {
      harness.setProviderSession({
        provider,
        providerInstanceId: instanceId,
        threadId,
        status: "running",
        activeTurnId: turnId,
        runtimeMode: "approval-required",
        createdAt,
        updatedAt: createdAt,
      });
      harness.emit({
        type: "turn.started",
        eventId: asEventId(`evt-owned-start-${turnId}`),
        provider,
        providerInstanceId: instanceId,
        threadId,
        turnId,
        createdAt,
        payload: {},
      });
      await waitForThread(
        harness.readModel,
        (thread) => thread.session?.status === "running" && thread.session.activeTurnId === turnId,
      );
    }

    it("flushes buffered output before the exact recovery marker and preserves Max selection", async () => {
      const dispatched: OrchestrationCommand[] = [];
      const harness = await createHarness({
        serverSettings: { enableAssistantStreaming: false },
        dispatchGate: (command, dispatch) => {
          dispatched.push(command);
          return dispatch(command);
        },
      });
      const turnId = asTurnId("turn-owned-runtime-lost");
      const modelSelection = {
        instanceId,
        model: "gpt-6-astra",
        options: [{ id: "reasoningEffort", value: "max" }],
      } as const;
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.meta.update",
          commandId: CommandId.make("cmd-ownership-max-selection"),
          threadId,
          modelSelection,
        }),
      );
      await startActiveTurn(harness, turnId);
      harness.clearProviderSessions();
      const text = "A private buffered assistant tail that must survive runtime loss.\n";
      harness.emit({
        type: "content.delta",
        eventId: asEventId("evt-owned-buffered-tail"),
        provider,
        providerInstanceId: instanceId,
        threadId,
        turnId,
        itemId: asItemId("item-owned-buffered-tail"),
        createdAt: "2026-01-01T00:00:02.000Z",
        payload: { streamKind: "assistant_text", delta: text },
      });
      harness.emit(lossEvent(turnId));
      await harness.drain();
      const thread = await waitForThread(
        harness.readModel,
        (candidate) =>
          candidate.session?.status === "stopped" && recoveryActivities(candidate).length > 0,
      );
      expect(thread.session).toMatchObject({
        status: "stopped",
        activeTurnId: null,
        providerInstanceId: instanceId,
        lastError: PROVIDER_RUNTIME_OWNERSHIP_LOST_REASON,
        updatedAt: lostAt,
      });
      expect(thread.latestTurn).toMatchObject({ turnId, state: "interrupted" });
      expect(thread.modelSelection).toEqual(modelSelection);
      expect(
        thread.messages.find((message) => message.id === "assistant:item-owned-buffered-tail"),
      ).toMatchObject({ text, streaming: false, turnId });
      const activities = recoveryActivities(thread);
      expect(activities).toHaveLength(1);
      expect(activities[0]).toMatchObject({
        kind: "runtime.warning",
        summary: "Reconnecting interrupted provider work",
        turnId,
        payload: {
          recovery: "provider-runtime-ownership-lost",
          sessionUpdatedAt: lostAt,
        },
      });
      expect(JSON.stringify(activities[0]?.payload)).not.toContain(text);
      const deltaIndex = dispatched.findIndex(
        (command) => command.type === "thread.message.assistant.delta",
      );
      const stopIndex = dispatched.findIndex(
        (command) => command.type === "thread.session.set" && command.session.status === "stopped",
      );
      expect(deltaIndex).toBeGreaterThanOrEqual(0);
      expect(stopIndex).toBeGreaterThan(deltaIndex);
    });

    it("ignores stale loss without closing a newer turn or discarding its buffered output", async () => {
      const harness = await createHarness({ serverSettings: { enableAssistantStreaming: false } });
      const oldTurnId = asTurnId("turn-owned-old");
      const newTurnId = asTurnId("turn-owned-new");
      await startActiveTurn(harness, oldTurnId);
      await startActiveTurn(harness, newTurnId, "2026-01-01T00:00:03.000Z");
      harness.emit({
        type: "content.delta",
        eventId: asEventId("evt-owned-new-buffered-tail"),
        provider,
        providerInstanceId: instanceId,
        threadId,
        turnId: newTurnId,
        itemId: asItemId("item-owned-new-buffered-tail"),
        createdAt: "2026-01-01T00:00:03.500Z",
        payload: { streamKind: "assistant_text", delta: "Newer turn output remains intact." },
      });
      harness.emit(lossEvent(oldTurnId));
      await harness.drain();
      const afterLoss = (await harness.readModel()).threads.find(
        (thread) => thread.id === threadId,
      )!;
      expect(afterLoss.session).toMatchObject({ status: "running", activeTurnId: newTurnId });
      expect(afterLoss.latestTurn).toMatchObject({ turnId: newTurnId, state: "running" });
      expect(recoveryActivities(afterLoss)).toHaveLength(0);

      // This completion has no fallback body, so only an intact ingestion
      // buffer can supply the output following the rejected old exit.
      harness.emit({
        type: "item.completed",
        eventId: asEventId("evt-owned-new-buffer-completed"),
        provider,
        providerInstanceId: instanceId,
        threadId,
        turnId: newTurnId,
        itemId: asItemId("item-owned-new-buffered-tail"),
        createdAt: "2026-01-01T00:00:05.000Z",
        payload: { itemType: "assistant_message", status: "completed" },
      });
      const completed = await waitForThread(harness.readModel, (thread) =>
        thread.messages.some(
          (message) =>
            message.id === "assistant:item-owned-new-buffered-tail" && !message.streaming,
        ),
      );
      expect(
        completed.messages.find(
          (message) => message.id === "assistant:item-owned-new-buffered-tail",
        )?.text,
      ).toBe("Newer turn output remains intact.");
    });

    for (const reason of ["Session stopped by the user.", "Provider process exited with code 1."]) {
      it(`does not request automatic recovery for an ordinary exit: ${reason}`, async () => {
        const harness = await createHarness();
        const turnId = asTurnId("turn-ordinary-exit");
        await startActiveTurn(harness, turnId);
        harness.clearProviderSessions();
        harness.emit({
          ...lossEvent(turnId),
          type: "session.exited",
          payload: { reason },
        });
        await harness.drain();
        const thread = await waitForThread(
          harness.readModel,
          (candidate) => candidate.session?.status === "stopped",
        );
        expect(recoveryActivities(thread)).toHaveLength(0);
        expect(thread.session?.lastError).not.toBe(PROVIDER_RUNTIME_OWNERSHIP_LOST_REASON);
      });
    }

    it("deduplicates repeated ownership-loss delivery after the stopped boundary", async () => {
      const harness = await createHarness();
      const turnId = asTurnId("turn-owned-replay");
      await startActiveTurn(harness, turnId);
      harness.clearProviderSessions();
      const event = lossEvent(turnId);
      harness.emit(event);
      harness.emit(event);
      await harness.drain();
      await waitForThread(harness.readModel, (thread) => recoveryActivities(thread).length === 1);
      // Even a distinct repeated observer event cannot create a second
      // recovery generation once the same turn has already been stopped.
      harness.emit(lossEvent(turnId, asEventId("evt-owned-runtime-lost-again")));
      await harness.drain();
      const thread = (await harness.readModel()).threads.find(
        (candidate) => candidate.id === threadId,
      )!;
      expect(recoveryActivities(thread)).toHaveLength(1);
      expect(thread.session).toMatchObject({
        status: "stopped",
        activeTurnId: null,
        updatedAt: lostAt,
      });
    });

    it("finishes a matching recovery marker after the terminal projection already committed", async () => {
      const harness = await createHarness();
      const turnId = asTurnId("turn-owned-marker-crash-window");
      await startActiveTurn(harness, turnId);
      harness.clearProviderSessions();
      // Model a process exit between durable session-set and activity append.
      // Replay may complete only that exact turn/time/reason boundary.
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("cmd-owned-loss-terminal-before-crash"),
          threadId,
          session: {
            threadId,
            status: "stopped",
            providerName: provider,
            providerInstanceId: instanceId,
            runtimeMode: "approval-required",
            activeTurnId: null,
            lastError: PROVIDER_RUNTIME_OWNERSHIP_LOST_REASON,
            updatedAt: lostAt,
          },
          createdAt: lostAt,
        }),
      );
      harness.emit(lossEvent(turnId));
      await harness.drain();
      const thread = await waitForThread(
        harness.readModel,
        (candidate) => recoveryActivities(candidate).length === 1,
      );
      expect(thread.session).toMatchObject({
        status: "stopped",
        activeTurnId: null,
        updatedAt: lostAt,
      });
      expect(recoveryActivities(thread)[0]).toMatchObject({
        turnId,
        payload: { recovery: "provider-runtime-ownership-lost", sessionUpdatedAt: lostAt },
      });
    });

    for (const mismatch of ["idle", "missing-turn", "different-instance"] as const) {
      it(`does not create a recovery marker for ${mismatch} ownership evidence`, async () => {
        const harness = await createHarness();
        const turnId = asTurnId(`turn-owned-${mismatch}`);
        if (mismatch !== "idle") await startActiveTurn(harness, turnId);
        const original = (await harness.readModel()).threads.find(
          (candidate) => candidate.id === threadId,
        )!;
        harness.emit({
          ...lossEvent(turnId),
          ...(mismatch === "missing-turn" ? { turnId: undefined } : {}),
          ...(mismatch === "different-instance"
            ? { providerInstanceId: ProviderInstanceId.make("codex-other") }
            : {}),
        });
        await harness.drain();
        const thread = (await harness.readModel()).threads.find(
          (candidate) => candidate.id === threadId,
        )!;
        expect(thread.session).toEqual(original.session);
        expect(recoveryActivities(thread)).toHaveLength(0);
      });
    }
  });

  it("maps runtime.error into errored session state", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "runtime.error",
      eventId: asEventId("evt-runtime-error"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-3"),
      payload: {
        message: "runtime exploded",
      },
    });

    const thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.session?.status === "error" &&
        entry.session?.activeTurnId === null &&
        entry.session?.lastError === "runtime exploded" &&
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) => activity.id === "evt-runtime-error",
        ),
    );
    const activity = thread.activities.find(
      (entry: ProviderRuntimeTestActivity) => entry.id === "evt-runtime-error",
    );
    const activityPayload =
      activity?.payload && typeof activity.payload === "object"
        ? (activity.payload as Record<string, unknown>)
        : undefined;

    expect(thread.session?.status).toBe("error");
    expect(thread.session?.lastError).toBe("runtime exploded");
    expect(activity?.kind).toBe("runtime.error");
    expect(activityPayload?.message).toBeUndefined();
    expect(activityPayload?.providerDiagnostic).toEqual({
      version: 1,
      status: "error",
      subject: { kind: "unknown" },
    });
    const retained = await Effect.runPromise(
      makeProviderActivityDiagnosticStore(harness.sql).read({
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-3"),
        activityId: asEventId("evt-runtime-error"),
      }),
    );
    expect(retained.diagnostic?.message).toBe("runtime exploded");
    expect(retained.diagnostic?.json).toContain("runtime exploded");
    expect(JSON.stringify(activityPayload)).not.toContain("runtime exploded");
  });

  it.each([false, true])(
    "retains terminal-only diagnostic and folds only a complete prior native error (prior=%s)",
    async (prior) => {
      const harness = await createHarness();
      const threadId = asThreadId("thread-1");
      const turnId = asTurnId("turn-private-terminal");
      const error = { message: "Private terminal detail", codexErrorInfo: "other" };
      const runtimeId = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000071");
      const identity = {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        subagentRuntimeId: runtimeId,
        threadId,
        turnId,
      };
      const native = {
        threadId: "native-root",
        turnId: "native-turn",
        subagentRuntimeId: runtimeId,
      };
      const startAt = "2026-01-01T00:00:01.000Z";
      const completedAt = "2026-01-01T00:00:03.000Z";
      harness.setProviderSession({
        ...identity,
        status: "ready",
        runtimeMode: "approval-required",
        createdAt: startAt,
        updatedAt: completedAt,
        lastError: error.message,
        codexRootTurnFailure: {
          turnId,
          providerThreadId: native.threadId,
          observedAt: completedAt,
        },
      });
      harness.emit({
        ...identity,
        type: "turn.started",
        eventId: asEventId("private-terminal-start"),
        createdAt: startAt,
        payload: {},
      });
      await harness.drain();
      if (prior) {
        harness.emit({
          ...identity,
          type: "runtime.error",
          eventId: asEventId("private-native-error"),
          createdAt: "2026-01-01T00:00:02.000Z",
          raw: {
            source: "codex.app-server.notification",
            method: "error",
            payload: { error, willRetry: false },
          },
          payload: { message: error.message },
          diagnostic: makeProviderDiagnostic({
            status: "error",
            subject: { kind: "root" },
            observedAt: "2026-01-01T00:00:02.000Z",
            source: "codex.app-server.notification",
            method: "error",
            native,
            message: error.message,
            payload: { error },
          }),
        });
        await harness.drain();
      }
      harness.emit({
        ...identity,
        type: "turn.completed",
        eventId: asEventId("private-native-completion"),
        createdAt: completedAt,
        payload: { state: "failed", errorMessage: error.message },
        diagnostic: makeProviderDiagnostic({
          status: "error",
          subject: { kind: "root" },
          observedAt: completedAt,
          source: "codex.app-server.notification",
          method: "turn/completed",
          native,
          message: error.message,
          payload: { turn: { id: native.turnId, status: "failed", error } },
        }),
      });
      await harness.drain();
      const thread = (await harness.readModel()).threads[0]!;
      const errors = thread.activities.filter((entry) => entry.kind === "runtime.error");
      expect(errors).toHaveLength(1);
      expect(errors[0]?.id).toBe(prior ? "private-native-error" : "private-native-completion");
      expect(errors[0]?.payload).toMatchObject({
        providerDiagnostic: { version: 1, status: "error", subject: { kind: "root" } },
      });
      expect(JSON.stringify(errors)).not.toContain(error.message);
      const retained = await Effect.runPromise(
        makeProviderActivityDiagnosticStore(harness.sql).read({
          threadId,
          turnId,
          activityId: errors[0]!.id,
        }),
      );
      expect(retained.diagnostic?.json).toContain(error.message);
      expect(thread.session?.lastError).toBe(error.message);
      expect(thread.latestTurn?.state).toBe("error");
      expect(thread.latestTurn?.completedAt).toBe(completedAt);
    },
  );

  it("publishes one categorized row when a Codex terminal echo omits unrelated turn fields", async () => {
    const harness = await createHarness();
    const threadId = asThreadId("thread-1");
    const turnId = asTurnId("turn-cyber-policy");
    const error = {
      message: "This content was flagged for possible cybersecurity risk.",
      codexErrorInfo: "cyberPolicy",
      additionalDetails: null,
      misalignment: null,
    };
    const runtimeId = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000072");
    const identity = {
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      subagentRuntimeId: runtimeId,
      threadId,
      turnId,
    };
    const native = { threadId: "native-root", turnId: "native-turn", subagentRuntimeId: runtimeId };
    const startAt = "2026-01-01T00:00:01.000Z";
    const completedAt = "2026-01-01T00:00:03.000Z";
    harness.setProviderSession({
      ...identity,
      status: "ready",
      runtimeMode: "approval-required",
      createdAt: startAt,
      updatedAt: completedAt,
      lastError: error.message,
      codexRootTurnFailure: { turnId, providerThreadId: native.threadId, observedAt: completedAt },
    });
    harness.emit({
      ...identity,
      type: "turn.started",
      eventId: asEventId("cyber-start"),
      createdAt: startAt,
      payload: {},
    });
    await harness.drain();
    harness.emit({
      ...identity,
      type: "runtime.error",
      eventId: asEventId("cyber-error"),
      createdAt: "2026-01-01T00:00:02.000Z",
      payload: { message: error.message },
      diagnostic: makeProviderDiagnostic({
        status: "error",
        subject: { kind: "root" },
        observedAt: "2026-01-01T00:00:02.000Z",
        source: "codex.app-server.notification",
        method: "error",
        native,
        message: error.message,
        payload: { threadId: native.threadId, turnId: native.turnId, willRetry: false, error },
      }),
    });
    await harness.drain();
    // Codex 0.157+ terminal turns carry items and native timing; the adapter
    // copies only the error envelope and marks the omitted remainder.
    harness.emit({
      ...identity,
      type: "turn.completed",
      eventId: asEventId("cyber-completion"),
      createdAt: completedAt,
      payload: { state: "failed", errorMessage: error.message },
      diagnostic: makeProviderDiagnostic({
        status: "error",
        subject: { kind: "root" },
        observedAt: completedAt,
        source: "codex.app-server.notification",
        method: "turn/completed",
        native,
        message: error.message,
        payload: {
          threadId: native.threadId,
          turn: { id: native.turnId, status: "failed", error },
        },
        omittedFields: true,
      }),
    });
    await harness.drain();
    const thread = (await harness.readModel()).threads[0]!;
    const errors = thread.activities.filter((entry) => entry.kind === "runtime.error");
    expect(errors).toHaveLength(1);
    expect(errors[0]?.id).toBe("cyber-error");
    expect(errors[0]?.payload).toMatchObject({ providerDiagnosticCategory: "cyber-policy" });
    expect(JSON.stringify(errors)).not.toContain(error.message);
  });

  it("does not publish a recorded marker or lose canonical failure when private occurrence persistence refuses a collision", async () => {
    const harness = await createHarness();
    const threadId = asThreadId("thread-1");
    const turnId = asTurnId("turn-private-refusal");
    const activityId = asEventId("private-collision");
    const at = "2026-01-01T00:00:01.000Z";
    const prior = makeProviderDiagnostic({
      status: "error",
      subject: { kind: "unknown" },
      observedAt: at,
      source: "synthetic",
      payload: { error: { message: "Foreign private detail" } },
    });
    // An isolated corrupt/foreign private row must not be rebound to this owner.
    // Production writes are admitted through the store; this fixture injects
    // the exact collision directly to exercise its immutable first-copy refusal.
    await Effect.runPromise(
      harness.sql`INSERT INTO provider_activity_diagnostics (activity_id, thread_id, turn_id, snapshot_json, created_at) VALUES (${activityId}, ${"foreign-thread"}, ${turnId}, ${JSON.stringify(prior.snapshot)}, ${at})`,
    );
    harness.emit({
      type: "runtime.error",
      eventId: activityId,
      provider: ProviderDriverKind.make("codex"),
      threadId,
      turnId,
      createdAt: at,
      payload: { message: "Current canonical failure" },
    });
    await harness.drain();
    const thread = (await harness.readModel()).threads[0]!;
    expect(thread.session?.lastError).toBe("Current canonical failure");
    const activity = thread.activities.find((entry) => entry.id === activityId);
    expect(activity?.kind).toBe("runtime.error");
    expect(activity?.payload).toEqual({});
    expect(JSON.stringify(activity)).not.toContain("Current canonical failure");
    const retained = await Effect.runPromise(
      makeProviderActivityDiagnosticStore(harness.sql).read({ threadId, turnId, activityId }),
    );
    expect(retained.diagnostic).toBeNull();
  });

  it.each(["insert", "echo"] as const)(
    "keeps canonical terminal failure visible when optional private SQL %s fails",
    async (operation) => {
      const logMessages: unknown[] = [];
      const harness = await createHarness({ logMessages });
      const threadId = asThreadId("thread-1");
      const turnId = asTurnId("private-sql-failure-turn");
      const runtimeId = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000072");
      const identity = {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        subagentRuntimeId: runtimeId,
        threadId,
        turnId,
      };
      const startedAt = "2026-01-01T00:00:01.000Z";
      const completedAt = "2026-01-01T00:00:02.000Z";
      const message = "Private failed response detail";
      harness.setProviderSession({
        ...identity,
        status: "ready",
        runtimeMode: "approval-required",
        createdAt: startedAt,
        updatedAt: completedAt,
        lastError: message,
        codexRootTurnFailure: { turnId, providerThreadId: "native-root", observedAt: completedAt },
      });
      harness.emit({
        ...identity,
        type: "turn.started",
        eventId: asEventId("private-sql-start"),
        createdAt: startedAt,
        payload: {},
      });
      await harness.drain();
      if (operation === "insert") {
        await Effect.runPromise(
          harness.sql`CREATE TRIGGER diagnostic_test_failure BEFORE INSERT ON provider_activity_diagnostics BEGIN SELECT RAISE(ABORT, 'private-sql-cause-sentinel'); END`,
        );
      } else {
        // This exact private-only schema outage must not prevent canonical
        // lifecycle/activity writes, or make a later event skip that failure.
        await Effect.runPromise(harness.sql`DROP TABLE provider_activity_diagnostics`);
      }
      harness.emit({
        ...identity,
        type: "turn.completed",
        eventId: asEventId("private-sql-completion"),
        createdAt: completedAt,
        payload: { state: "failed", errorMessage: message },
        diagnostic: makeProviderDiagnostic({
          status: "error",
          subject: { kind: "root" },
          observedAt: completedAt,
          source: "codex.app-server.notification",
          native: { threadId: "native-root", turnId: "native-turn", subagentRuntimeId: runtimeId },
          payload: { turn: { error: { message } } },
        }),
      });
      await harness.drain();
      const thread = (await harness.readModel()).threads[0]!;
      expect(thread.session?.lastError).toBe(message);
      expect(thread.latestTurn).toMatchObject({ turnId, state: "error", completedAt });
      const activity = thread.activities.find((entry) => entry.id === "private-sql-completion");
      expect(activity?.kind).toBe("runtime.error");
      expect(activity?.payload).toEqual({});
      expect(JSON.stringify(activity)).not.toContain(message);
      const logs = JSON.stringify(logMessages);
      expect(logs).toContain("provider diagnostic capture unavailable");
      if (operation === "echo")
        expect(logs).toContain("provider diagnostic echo lookup unavailable");
      expect(logs).not.toContain("private-sql-cause-sentinel");
      expect(logs).not.toContain(message);
      expect(logs).not.toContain("provider runtime ingestion failed to process event");
    },
  );

  it("keeps the session running and records transient retry warnings during an active turn", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-warning-turn-started"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-warning"),
      payload: {},
    });

    harness.emit({
      type: "runtime.warning",
      eventId: asEventId("evt-warning-runtime"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-warning"),
      payload: {
        message: "Reconnecting... 2/5",
        detail: {
          willRetry: true,
        },
      },
    });
    await harness.drain();

    const thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.session?.status === "running" &&
        entry.session?.activeTurnId === "turn-warning" &&
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) => activity.id === "evt-warning-runtime",
        ),
    );
    const activity = thread.activities.find(
      (entry: ProviderRuntimeTestActivity) => entry.id === "evt-warning-runtime",
    );
    const payload =
      activity?.payload && typeof activity.payload === "object"
        ? (activity.payload as Record<string, unknown>)
        : undefined;
    expect(thread.session?.status).toBe("running");
    expect(thread.session?.activeTurnId).toBe("turn-warning");
    expect(thread.session?.lastError).toBeNull();
    expect(activity?.kind).toBe("runtime.warning");
    expect(activity?.summary).toBe("Provider transport retrying");
    expect(payload?.message).toBe("Reconnecting... 2/5");
    expect(payload?.retrying).toBe(true);
  });

  it("keeps pending turn starts busy across provider ready and idle startup events", async () => {
    const harness = await createHarness();
    const requestedAt = "2026-01-01T00:00:00.000Z";
    const startedAt = "2026-01-01T00:00:05.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-pending-start-lifecycle"),
        threadId: asThreadId("thread-1"),
        message: {
          messageId: asMessageId("msg-pending-start-lifecycle"),
          role: "user",
          text: "hello",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: requestedAt,
      }),
    );

    await waitForThread(
      harness.readModel,
      (entry) => entry.session?.status === "starting" && entry.session?.activeTurnId === null,
    );

    harness.emit({
      type: "session.started",
      eventId: asEventId("evt-pending-start-session-started"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:01.000Z",
      threadId: asThreadId("thread-1"),
      message: "session started",
    });
    harness.emit({
      type: "session.state.changed",
      eventId: asEventId("evt-pending-start-session-ready"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:02.000Z",
      threadId: asThreadId("thread-1"),
      payload: {
        state: "ready",
      },
    });
    harness.emit({
      type: "thread.started",
      eventId: asEventId("evt-pending-start-thread-started"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:03.000Z",
      threadId: asThreadId("thread-1"),
    });
    harness.emit({
      type: "thread.state.changed",
      eventId: asEventId("evt-pending-start-thread-idle"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:04.000Z",
      threadId: asThreadId("thread-1"),
      payload: {
        state: "idle",
      },
    });
    await harness.drain();

    const stillStarting = await waitForThread(
      harness.readModel,
      (entry) => entry.session?.status === "starting" && entry.session?.activeTurnId === null,
    );
    expect(stillStarting.session?.status).toBe("starting");
    expect(stillStarting.session?.activeTurnId).toBeNull();

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-pending-start-turn-started"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: startedAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-pending-start"),
      payload: {},
    });

    const running = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.session?.status === "running" &&
        entry.session?.activeTurnId === "turn-pending-start" &&
        entry.latestTurn?.turnId === "turn-pending-start",
    );
    expect(running.latestTurn?.requestedAt).toBe(requestedAt);
    expect(running.latestTurn?.startedAt).toBe(startedAt);
  });

  it.each([
    ["turn.completed", { state: "completed" }],
    ["turn.aborted", { reason: "Synthetic interruption" }],
    ["session.exited", { exitKind: "graceful" }],
    ["runtime.error", { message: "Synthetic failure" }],
    ["thread.state.changed", { state: "idle" }],
    ["session.state.changed", { state: "ready" }],
  ])(
    "does not let an old %s observation race a newer accepted turn into ready",
    async (type, payload) => {
      const terminalDispatchStarted = Effect.runSync(Deferred.make<void>());
      const releaseTerminalDispatch = Effect.runSync(Deferred.make<void>());
      const oldTurn = asTurnId("completed-resume-turn");
      const newTurn = asTurnId("newly-accepted-turn");
      const harness = await createHarness({
        dispatchGate: (command, dispatch) =>
          command.type === "thread.session.set" &&
          String(command.commandId).includes(":late-resume-completion:")
            ? Deferred.succeed(terminalDispatchStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseTerminalDispatch)),
                Effect.andThen(dispatch(command)),
              )
            : dispatch(command),
      });
      const oldCompletedAt = "2026-01-01T00:00:01.000Z";
      const acceptedAt = "2026-01-01T00:00:02.000Z";
      if (type === "turn.aborted") {
        harness.emit({
          type: "thread.goal.updated",
          eventId: asEventId("active-goal-before-old-abort"),
          provider: ProviderDriverKind.make("codex"),
          threadId: asThreadId("thread-1"),
          createdAt: oldCompletedAt,
          payload: {
            goal: {
              threadId: asThreadId("thread-1"),
              objective: "Synthetic goal",
              status: "active",
              tokenBudget: null,
              tokensUsed: 0,
              timeUsedSeconds: 0,
              createdAt: oldCompletedAt,
              updatedAt: oldCompletedAt,
            },
          },
        });
        await harness.drain();
      }
      const delayedEvent = {
        type,
        eventId: asEventId("late-resume-completion"),
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        turnId: oldTurn,
        createdAt: oldCompletedAt,
        payload,
      };
      harness.emit(delayedEvent);
      await Effect.runPromise(Deferred.await(terminalDispatchStarted));

      // Ingestion has already checked the old idle shell. The reactor's
      // successful turn/start ACK commits before that deferred completion can
      // enter the engine's serial command queue, exactly as during resume.
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("server:new-turn-accepted"),
          threadId: asThreadId("thread-1"),
          session: {
            threadId: asThreadId("thread-1"),
            status: "running",
            providerName: "codex",
            runtimeMode: "approval-required",
            activeTurnId: newTurn,
            lastError: null,
            updatedAt: acceptedAt,
          },
          createdAt: acceptedAt,
        }),
      );
      await Effect.runPromise(Deferred.succeed(releaseTerminalDispatch, undefined));
      await harness.drain();
      const thread = (await harness.readModel()).threads[0]!;
      expect(thread.session).toMatchObject({ status: "running", activeTurnId: newTurn });
      expect(thread.latestTurn).toMatchObject({
        turnId: newTurn,
        state: "running",
        completedAt: null,
      });
      // A receipt replay must remain a benign rejected observation. It cannot
      // poison ingestion or interfere with a later genuine completion.
      harness.emit(delayedEvent);
      harness.emit({
        type: "turn.completed",
        eventId: asEventId("genuine-new-turn-completion"),
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        turnId: newTurn,
        createdAt: "2026-01-01T00:00:03.000Z",
        payload: { state: "completed" },
      });
      await harness.drain();
      expect((await harness.readModel()).threads[0]?.latestTurn).toMatchObject({
        turnId: newTurn,
        // Active-goal continuation intentionally keeps the turn row busy
        // until the independent terminal checkpoint/next native turn arrives.
        state: type === "turn.aborted" ? "running" : "completed",
      });
      if (type === "turn.aborted") {
        // The rejected old abort must not install a cancellation barrier for
        // the newer goal turn, even though both belong to the same thread.
        expect((await harness.readModel()).threads[0]?.session?.status).toBe("starting");
      }
    },
  );

  it("preserves active turn ownership across session-ready initialization metadata", async () => {
    const harness = await createHarness();
    const turnId = asTurnId("live-after-ready");
    harness.emit({
      type: "turn.started",
      eventId: asEventId("live-before-ready"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      turnId,
      createdAt: "2026-01-01T00:00:01.000Z",
      payload: {},
    });
    await harness.drain();
    harness.emit({
      type: "session.state.changed",
      eventId: asEventId("delayed-session-ready"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:02.000Z",
      payload: { state: "ready" },
    });
    await harness.drain();
    const thread = (await harness.readModel()).threads[0]!;
    expect(thread.session).toMatchObject({ status: "running", activeTurnId: turnId });
    expect(thread.latestTurn).toMatchObject({ state: "running", completedAt: null });
  });

  it("does not let terminal resume history consume a newer pending start", async () => {
    const harness = await createHarness();
    const turnId = asTurnId("historical-terminal-turn");
    for (const type of ["turn.started", "turn.completed"] as const) {
      harness.emit({
        type,
        eventId: asEventId(`original-${type}`),
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        turnId,
        createdAt:
          type === "turn.started" ? "2026-01-01T00:00:01.000Z" : "2026-01-01T00:00:02.000Z",
        payload: type === "turn.completed" ? { state: "completed" } : {},
      });
    }
    await harness.drain();
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("new-pending-after-terminal"),
        threadId: asThreadId("thread-1"),
        message: {
          messageId: asMessageId("new-pending-message"),
          role: "user",
          text: "synthetic",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:03.000Z",
      }),
    );
    for (const type of ["turn.started", "turn.completed"] as const) {
      harness.emit({
        type,
        eventId: asEventId(`historical-resume-${type}`),
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        turnId,
        createdAt:
          type === "turn.started" ? "2026-01-01T00:00:01.000Z" : "2026-01-01T00:00:02.000Z",
        payload: type === "turn.completed" ? { state: "completed" } : {},
      });
    }
    await harness.drain();
    const thread = (await harness.readModel()).threads[0]!;
    expect(thread.session).toMatchObject({ status: "starting", activeTurnId: null });
    expect(await harness.readTurnStartBinding(asThreadId("thread-1"), null)).toMatchObject({
      messageId: "new-pending-message",
    });
  });

  it("lets Codex turn.started repair a provisional ACK active turn id", async () => {
    const harness = await createHarness();
    const provisionalTurnId = asTurnId("turn-provisional-ack");
    const concreteTurnId = asTurnId("turn-provider-active");
    const sessionAt = "2026-01-01T00:00:01.000Z";
    const startedAt = "2026-01-01T00:00:02.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-provisional-active"),
        threadId: asThreadId("thread-1"),
        session: {
          threadId: asThreadId("thread-1"),
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: provisionalTurnId,
          updatedAt: sessionAt,
          lastError: null,
        },
        createdAt: sessionAt,
      }),
    );
    await waitForThread(
      harness.readModel,
      (entry) =>
        entry.session?.status === "running" && entry.session.activeTurnId === provisionalTurnId,
    );

    harness.setProviderSession({
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      status: "running",
      runtimeMode: "approval-required",
      threadId: asThreadId("thread-1"),
      createdAt: sessionAt,
      updatedAt: startedAt,
      activeTurnId: concreteTurnId,
    });

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-concrete-provider-turn-started"),
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      createdAt: startedAt,
      threadId: asThreadId("thread-1"),
      turnId: concreteTurnId,
      payload: {},
    });

    const repaired = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.session?.status === "running" &&
        entry.session.activeTurnId === concreteTurnId &&
        entry.latestTurn?.turnId === concreteTurnId,
    );

    expect(repaired.latestTurn?.startedAt).toBe(startedAt);
  });

  it("repairs a stale projected Codex active turn from provider-owned active work", async () => {
    const harness = await createHarness();
    const staleTurnId = asTurnId("turn-stale-projection");
    const concreteTurnId = asTurnId("turn-provider-work");
    const sessionAt = "2026-01-01T00:00:01.000Z";
    const workAt = "2026-01-01T00:00:03.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-stale-active"),
        threadId: asThreadId("thread-1"),
        session: {
          threadId: asThreadId("thread-1"),
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: staleTurnId,
          updatedAt: sessionAt,
          lastError: null,
        },
        createdAt: sessionAt,
      }),
    );
    await waitForThread(
      harness.readModel,
      (entry) => entry.session?.status === "running" && entry.session.activeTurnId === staleTurnId,
    );

    harness.setProviderSession({
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      status: "running",
      runtimeMode: "approval-required",
      threadId: asThreadId("thread-1"),
      createdAt: sessionAt,
      updatedAt: workAt,
      activeTurnId: concreteTurnId,
    });

    harness.emit({
      type: "item.started",
      eventId: asEventId("evt-concrete-provider-work"),
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      createdAt: workAt,
      threadId: asThreadId("thread-1"),
      turnId: concreteTurnId,
      payload: {
        itemType: "command_execution",
        status: "in_progress",
        title: "Command run",
        detail: "echo ok",
      },
    });

    const repaired = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.session?.status === "running" &&
        entry.session.activeTurnId === concreteTurnId &&
        entry.latestTurn?.turnId === concreteTurnId &&
        entry.activities.some((activity) => activity.turnId === concreteTurnId),
    );

    expect(repaired.latestTurn?.startedAt).toBe(workAt);
    expect(repaired.activities.some((activity) => activity.turnId === concreteTurnId)).toBe(true);
  });

  it("treats a provider tool heartbeat as provider-owned active work", async () => {
    const harness = await createHarness();
    const staleTurnId = asTurnId("turn-stale-tool-heartbeat");
    const concreteTurnId = asTurnId("turn-provider-tool-heartbeat");
    const sessionAt = "2026-01-01T00:00:01.000Z";
    const heartbeatAt = "2026-01-01T00:00:03.000Z";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-stale-provider-turn-started"),
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      createdAt: sessionAt,
      threadId: asThreadId("thread-1"),
      turnId: staleTurnId,
      payload: {},
    });
    await waitForThread(
      harness.readModel,
      (entry) => entry.session?.status === "running" && entry.session.activeTurnId === staleTurnId,
    );

    harness.setProviderSession({
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      status: "running",
      runtimeMode: "approval-required",
      threadId: asThreadId("thread-1"),
      createdAt: sessionAt,
      updatedAt: heartbeatAt,
      activeTurnId: concreteTurnId,
    });

    harness.emit({
      type: "tool.progress",
      eventId: asEventId("evt-provider-tool-heartbeat"),
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      createdAt: heartbeatAt,
      threadId: asThreadId("thread-1"),
      turnId: concreteTurnId,
      payload: {
        toolUseId: "tool-heartbeat-1",
        toolName: "Bash",
        elapsedSeconds: 30,
      },
    });

    const repaired = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.session?.status === "running" &&
        entry.session.activeTurnId === concreteTurnId &&
        entry.latestTurn?.turnId === concreteTurnId &&
        entry.latestTurn.state === "running",
    );

    expect(repaired.latestTurn?.startedAt).toBe(heartbeatAt);
    expect(
      repaired.activities.some((activity) => activity.id === "evt-provider-tool-heartbeat"),
    ).toBe(false);
  });

  it("promotes marked OpenCode reasoning snapshots to one replace-in-place thinking row", async () => {
    const harness = await createHarness();
    const startedAt = "2026-01-01T00:00:00.000Z";
    harness.emit({
      type: "turn.started",
      eventId: asEventId("opencode-thinking-turn"),
      provider: ProviderDriverKind.make("opencode"),
      createdAt: startedAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-opencode-thinking"),
      payload: {},
    });
    const markers = {
      summaryVersion: 1,
      streamKind: "reasoning_summary_text",
      truncated: false,
    } as const;
    harness.emit({
      type: "item.updated",
      eventId: asEventId("opencode-thinking-live"),
      provider: ProviderDriverKind.make("opencode"),
      createdAt: startedAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-opencode-thinking"),
      itemId: asItemId("prt_reasoning_1"),
      payload: {
        itemType: "reasoning",
        status: "inProgress",
        title: "OpenCode thinking",
        detail: "Reading the adapter",
        data: markers,
      },
    });
    const live = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some((activity) => activity.kind === "reasoning.summary"),
    );
    const liveRow = live.activities.find((activity) => activity.kind === "reasoning.summary");
    expect(liveRow?.summary).toBe("OpenCode thinking");
    expect(liveRow?.id.startsWith("opencode-summary:")).toBe(true);
    // An unmarked OpenCode reasoning item (for example a raw native part) is
    // not summary authority even from an admitted provider.
    harness.emit({
      type: "item.updated",
      eventId: asEventId("opencode-unmarked"),
      provider: ProviderDriverKind.make("opencode"),
      createdAt: startedAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-opencode-thinking"),
      itemId: asItemId("prt_unmarked"),
      payload: {
        itemType: "reasoning",
        detail: "not promoted",
        data: { streamKind: "reasoning_text" },
      },
    });
    harness.emit({
      type: "item.completed",
      eventId: asEventId("opencode-thinking-final"),
      provider: ProviderDriverKind.make("opencode"),
      createdAt: startedAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-opencode-thinking"),
      itemId: asItemId("prt_reasoning_1"),
      payload: {
        itemType: "reasoning",
        status: "completed",
        title: "OpenCode thinking",
        detail: "Reading the adapter; the delta path is missing a guard.",
        data: markers,
      },
    });
    const settled = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some(
        (activity) =>
          activity.kind === "reasoning.summary" &&
          (activity.payload as { status?: string }).status === "completed",
      ),
    );
    const rows = settled.activities.filter((activity) => activity.kind === "reasoning.summary");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe(liveRow?.id);
    expect(rows[0]?.createdAt).toBe(startedAt);
    expect(rows[0]?.payload).toEqual({
      summaryVersion: 1,
      provider: "opencode",
      itemId: "prt_reasoning_1",
      streamKind: "reasoning_summary_text",
      detail: "Reading the adapter; the delta path is missing a guard.",
      status: "completed",
      truncated: false,
    });
    expect(settled.messages).toHaveLength(0);
  });

  it("retains bounded Claude summary snapshots separately from answers and keeps sanitized primary command starts", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    harness.emit({
      type: "turn.started",
      eventId: asEventId("summary-turn"),
      provider: ProviderDriverKind.make("claudeAgent"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-summary"),
      payload: {},
    });
    let liveSummaryId: string | undefined;
    for (const [id, type, detail] of [
      ["summary-live", "item.updated", "Inspected the adapter"],
      ["summary-final", "item.completed", "Inspected the adapter; tests next"],
    ] as const) {
      harness.emit({
        type,
        eventId: asEventId(id),
        provider: ProviderDriverKind.make("claudeAgent"),
        createdAt: now,
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-summary"),
        itemId: asItemId("summary-block"),
        payload: {
          itemType: "reasoning",
          status: type === "item.completed" ? "completed" : "inProgress",
          title: "Claude summary",
          detail,
          data: {
            summaryVersion: 1,
            streamKind: "reasoning_summary_text",
            truncated: false,
            signature: "must-not-promote",
          },
        },
      });
      if (type === "item.updated") {
        const live = await waitForThread(harness.readModel, (entry) =>
          entry.activities.some(
            (activity) =>
              activity.kind === "reasoning.summary" &&
              (activity.payload as { status?: string }).status === "inProgress",
          ),
        );
        const snapshots = live.activities.filter(
          (activity) => activity.kind === "reasoning.summary",
        );
        expect(snapshots).toHaveLength(1);
        expect((snapshots[0]?.payload as { detail?: string }).detail).toBe("Inspected the adapter");
        expect(snapshots[0]?.createdAt).toBe(now);
        liveSummaryId = snapshots[0]?.id;
      }
    }
    harness.emit({
      type: "item.started",
      eventId: asEventId("bash-start"),
      provider: ProviderDriverKind.make("claudeAgent"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-summary"),
      itemId: asItemId("bash-item"),
      payload: {
        itemType: "command_execution",
        status: "inProgress",
        title: "Command run",
        data: {
          toolName: "Bash",
          commandInspectionVersion: 1,
          input: { command: "corepack yarn test", description: "Verify" },
          startedAt: now,
        },
      },
    });
    // Neither another provider nor an unmarked Claude reasoning item is public
    // summary authority, and tool heartbeats retain their existing quiet path.
    for (const [provider, data] of [
      ["codex", { streamKind: "reasoning_summary_text", truncated: false }],
      ["claudeAgent", { streamKind: "reasoning_text" }],
    ] as const) {
      harness.emit({
        type: "item.updated",
        eventId: asEventId(`unowned-${provider}`),
        provider: ProviderDriverKind.make(provider),
        createdAt: now,
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-summary"),
        itemId: asItemId(`unowned-${provider}`),
        payload: { itemType: "reasoning", detail: "not promoted", data },
      });
    }
    const thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.activities.some((activity) => activity.id === "bash-start") &&
        entry.activities.some(
          (activity) =>
            activity.kind === "reasoning.summary" &&
            (activity.payload as { status?: string }).status === "completed",
        ),
    );
    const summaries = thread.activities.filter((activity) => activity.kind === "reasoning.summary");
    expect(summaries).toHaveLength(1);
    expect(summaries[0]?.id).toBe(liveSummaryId);
    expect(summaries[0]?.createdAt).toBe(now);
    expect(summaries[0]?.payload).toEqual({
      summaryVersion: 1,
      provider: "claudeAgent",
      itemId: "summary-block",
      streamKind: "reasoning_summary_text",
      detail: "Inspected the adapter; tests next",
      status: "completed",
      truncated: false,
    });
    expect(thread.messages).toHaveLength(0);
    const started = thread.activities.find((activity) => activity.id === "bash-start");
    expect((started?.payload as { data?: unknown }).data).toEqual({
      toolName: "Bash",
      commandInspectionVersion: 1,
      inspectionProvider: "claudeAgent",
      input: { command: "corepack yarn test", description: "Verify" },
      startedAt: now,
    });
    expect(thread.activities.some((activity) => activity.id.startsWith("unowned-"))).toBe(false);
  });

  it("retains exact Claude task/tool display correlation without borrowing task ids or other providers", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    harness.emit({
      type: "turn.started",
      eventId: asEventId("background-turn"),
      provider: ProviderDriverKind.make("claudeAgent"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-background"),
      payload: {},
    });
    for (const provider of ["claudeAgent", "codex"] as const) {
      for (const type of ["task.started", "task.progress", "task.completed"] as const) {
        harness.emit({
          type,
          eventId: asEventId(`${provider}-${type}`),
          provider: ProviderDriverKind.make(provider),
          createdAt: now,
          threadId: asThreadId("thread-1"),
          turnId: asTurnId("turn-background"),
          providerRefs: { providerItemId: ProviderItemId.make("exact-command") },
          payload: {
            taskId: RuntimeTaskId.make(`${provider}-native-task`),
            description: "Command description",
            status: "failed",
            summary: "Command failed",
          },
        });
      }
    }
    harness.emit({
      type: "task.completed",
      eventId: asEventId("unidentified-task"),
      provider: ProviderDriverKind.make("claudeAgent"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-background"),
      payload: {
        taskId: RuntimeTaskId.make("exact-command"),
        status: "failed",
        summary: "Command failed",
      },
    });
    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some(({ id }) => id === "unidentified-task"),
    );
    for (const provider of ["claudeAgent", "codex"] as const) {
      for (const kind of ["task.started", "task.progress", "task.completed"] as const) {
        const activity = thread.activities.find(({ id }) => id === `${provider}-${kind}`);
        expect(activity?.kind).toBe(kind);
        if (provider === "claudeAgent")
          expect(activity?.payload).toHaveProperty("workLogToolCallId", "exact-command");
        else expect(activity?.payload).not.toHaveProperty("workLogToolCallId");
      }
    }
    const unlinked = thread.activities.find(({ id }) => id === "unidentified-task");
    expect(unlinked?.payload).not.toHaveProperty("workLogToolCallId");
    expect(unlinked?.tone).toBe("error");
  });

  it("strips counterfeit command inspector provenance from other provider lifecycle data", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    harness.emit({
      type: "turn.started",
      eventId: asEventId("counterfeit-turn"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-counterfeit"),
      payload: {},
    });
    for (const type of ["item.started", "item.updated", "item.completed"] as const)
      harness.emit({
        type,
        eventId: asEventId(`counterfeit-${type}`),
        provider: ProviderDriverKind.make("codex"),
        createdAt: now,
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-counterfeit"),
        itemId: asItemId("counterfeit-item"),
        payload: {
          itemType: "command_execution",
          status: type === "item.completed" ? "completed" : "inProgress",
          data: {
            toolName: "Bash",
            commandInspectionVersion: 1,
            inspectionProvider: "claudeAgent",
            input: { command: "counterfeit" },
            output: "counterfeit",
          },
        },
      });
    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some((activity) => activity.id === "counterfeit-item.completed"),
    );
    for (const activity of thread.activities.filter((entry) =>
      entry.id.startsWith("counterfeit-item."),
    )) {
      const data = (activity.payload as { data?: Record<string, unknown> }).data;
      expect(data?.commandInspectionVersion).toBeUndefined();
      expect(data?.inspectionProvider).toBeUndefined();
    }
  });

  it("maps session/thread lifecycle and item.started into session/activity projections", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "session.started",
      eventId: asEventId("evt-session-started"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      message: "session started",
    });
    harness.emit({
      type: "thread.started",
      eventId: asEventId("evt-thread-started"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
    });
    harness.emit({
      type: "item.started",
      eventId: asEventId("evt-tool-started"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-9"),
      payload: {
        itemType: "command_execution",
        status: "in_progress",
        title: "Read file",
        detail: "/tmp/file.ts",
      },
    });

    const thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.session?.status === "ready" &&
        entry.session?.activeTurnId === null &&
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) => activity.kind === "tool.started",
        ),
    );

    expect(thread.session?.status).toBe("ready");
    expect(
      thread.activities.some(
        (activity: ProviderRuntimeTestActivity) => activity.kind === "tool.started",
      ),
    ).toBe(true);
  });

  it("consumes P1 runtime events into thread metadata, diff checkpoints, and activities", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "thread.metadata.updated",
      eventId: asEventId("evt-thread-metadata-updated"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      payload: {
        name: "Renamed by provider",
        metadata: { source: "provider" },
      },
    });

    harness.emit({
      type: "turn.plan.updated",
      eventId: asEventId("evt-turn-plan-updated"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-p1"),
      payload: {
        explanation: "Working through the plan",
        plan: [
          { step: "Inspect files", status: "completed" },
          { step: "Apply patch", status: "in_progress" },
        ],
      },
    });

    harness.emit({
      type: "item.updated",
      eventId: asEventId("evt-item-updated"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-p1"),
      itemId: asItemId("item-p1-tool"),
      payload: {
        itemType: "command_execution",
        status: "in_progress",
        title: "Run tests",
        detail: "yarn test",
        data: { pid: 123 },
      },
    });

    harness.emit({
      type: "runtime.warning",
      eventId: asEventId("evt-runtime-warning"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-p1"),
      payload: {
        message: "Provider got slow",
        detail: { latencyMs: 1500 },
      },
    });

    harness.emit({
      type: "turn.diff.updated",
      eventId: asEventId("evt-turn-diff-updated"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-p1"),
      itemId: asItemId("item-p1-assistant"),
      payload: {
        unifiedDiff: "diff --git a/file.txt b/file.txt\n+hello\n",
      },
    });

    const thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.title === "Renamed by provider" &&
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) => activity.kind === "turn.plan.updated",
        ) &&
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) => activity.kind === "tool.updated",
        ) &&
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) => activity.kind === "runtime.warning",
        ),
    );

    expect(thread.title).toBe("Renamed by provider");

    const planActivity = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "evt-turn-plan-updated",
    );
    const planPayload =
      planActivity?.payload && typeof planActivity.payload === "object"
        ? (planActivity.payload as Record<string, unknown>)
        : undefined;
    expect(planActivity?.kind).toBe("turn.plan.updated");
    expect(Array.isArray(planPayload?.plan)).toBe(true);

    const toolUpdate = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "evt-item-updated",
    );
    const toolUpdatePayload =
      toolUpdate?.payload && typeof toolUpdate.payload === "object"
        ? (toolUpdate.payload as Record<string, unknown>)
        : undefined;
    expect(toolUpdate?.kind).toBe("tool.updated");
    expect(toolUpdatePayload?.itemType).toBe("command_execution");
    expect(toolUpdatePayload?.status).toBe("in_progress");

    const warning = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "evt-runtime-warning",
    );
    const warningPayload =
      warning?.payload && typeof warning.payload === "object"
        ? (warning.payload as Record<string, unknown>)
        : undefined;
    expect(warning?.kind).toBe("runtime.warning");
    expect(warningPayload?.message).toBe("Provider got slow");
    expect(thread.checkpoints).toEqual([]);
  });

  it("projects context window updates into normalized thread activities", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "thread.token-usage.updated",
      eventId: asEventId("evt-thread-token-usage-updated"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      payload: {
        usage: {
          usedTokens: 1075,
          totalProcessedTokens: 10_200,
          maxTokens: 128_000,
          inputTokens: 1000,
          cachedInputTokens: 500,
          outputTokens: 50,
          reasoningOutputTokens: 25,
          lastUsedTokens: 1075,
          lastInputTokens: 1000,
          lastCachedInputTokens: 500,
          lastOutputTokens: 50,
          lastReasoningOutputTokens: 25,
          compactsAutomatically: true,
        },
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) => activity.kind === "context-window.updated",
      ),
    );

    const usageActivity = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.kind === "context-window.updated",
    );
    expect(usageActivity).toBeDefined();
    expect(usageActivity?.payload).toMatchObject({
      usedTokens: 1075,
      totalProcessedTokens: 10_200,
      maxTokens: 128_000,
      inputTokens: 1000,
      cachedInputTokens: 500,
      outputTokens: 50,
      reasoningOutputTokens: 25,
      lastUsedTokens: 1075,
      compactsAutomatically: true,
    });
  });

  it("keeps a zero-token Gemini context sample from the current idle owner", async () => {
    const harness = await createHarness();
    const createdAt = "2026-01-01T00:00:01.000Z";
    const threadId = asThreadId("thread-1");
    const owner = {
      threadId,
      provider: ProviderDriverKind.make("gemini"),
      providerInstanceId: ProviderInstanceId.make("gemini-context"),
      subagentRuntimeId: SubagentRuntimeId.make("00000000-0000-4000-8000-000000000031"),
    };
    const staleRuntimeId = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000032");
    harness.setProviderSession({
      ...owner,
      status: "ready",
      runtimeMode: "approval-required",
      createdAt,
      updatedAt: createdAt,
    });
    harness.emit({
      ...owner,
      type: "session.state.changed",
      eventId: asEventId("gemini-context-session-ready"),
      createdAt,
      payload: { state: "ready" },
    });
    const initial = await waitForThread(
      harness.readModel,
      (thread) => thread.session?.subagentRuntimeId === owner.subagentRuntimeId,
    );
    harness.emit({
      ...owner,
      type: "thread.token-usage.updated",
      eventId: asEventId("gemini-context-empty"),
      createdAt: "2026-01-01T00:00:02.000Z",
      payload: { usage: { usedTokens: 0, maxTokens: 512_000 } },
    });
    harness.emit({
      ...owner,
      subagentRuntimeId: staleRuntimeId,
      type: "thread.token-usage.updated",
      eventId: asEventId("gemini-context-stale"),
      createdAt: "2026-01-01T00:00:03.000Z",
      payload: { usage: { usedTokens: 102, maxTokens: 1_000 } },
    });
    await harness.drain();
    const thread = (await harness.readModel()).threads[0]!;
    expect(thread.session).toEqual(initial.session);
    expect(thread.latestTurn).toEqual(initial.latestTurn);
    expect(
      thread.activities.filter((activity) => activity.kind === "context-window.updated"),
    ).toEqual([
      expect.objectContaining({
        id: "gemini-context-empty",
        turnId: null,
        payload: { usedTokens: 0, maxTokens: 512_000, geminiContextWindowVersion: 1 },
      }),
    ]);
  });

  it("projects Claude usage snapshots with context window into normalized thread activities", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "thread.token-usage.updated",
      eventId: asEventId("evt-thread-token-usage-updated-claude-window"),
      provider: ProviderDriverKind.make("claudeAgent"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      payload: {
        usage: {
          usedTokens: 31_251,
          lastUsedTokens: 31_251,
          maxTokens: 200_000,
          toolUses: 25,
          durationMs: 43_567,
        },
      },
      raw: {
        source: "claude.sdk.message",
        method: "claude/result/success",
        payload: {},
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) => activity.kind === "context-window.updated",
      ),
    );

    const usageActivity = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.kind === "context-window.updated",
    );
    expect(usageActivity?.payload).toMatchObject({
      usedTokens: 31_251,
      lastUsedTokens: 31_251,
      maxTokens: 200_000,
      toolUses: 25,
      durationMs: 43_567,
    });
  });

  it("projects compacted thread state into context compaction activities", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "thread.state.changed",
      eventId: asEventId("evt-thread-compacted"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-1"),
      payload: {
        state: "compacted",
        detail: { source: "provider" },
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) => activity.kind === "context-compaction",
      ),
    );

    const activity = thread.activities.find(
      (candidate: ProviderRuntimeTestActivity) => candidate.kind === "context-compaction",
    );
    expect(activity?.summary).toBe("Context compacted");
    expect(activity?.tone).toBe("info");
  });

  it("projects Codex task lifecycle chunks into thread activities", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "task.started",
      eventId: asEventId("evt-task-started"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-task-1"),
      payload: {
        taskId: "turn-task-1",
        taskType: "plan",
      },
    });

    harness.emit({
      type: "task.progress",
      eventId: asEventId("evt-task-progress"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-task-1"),
      payload: {
        taskId: "turn-task-1",
        description: "Comparing the desktop rollout chunks to the app-server stream.",
        summary: "Code reviewer is validating the desktop rollout chunks.",
      },
    });

    harness.emit({
      type: "task.completed",
      eventId: asEventId("evt-task-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-task-1"),
      payload: {
        taskId: "turn-task-1",
        status: "completed",
        summary: "<proposed_plan>\n# Plan title\n</proposed_plan>",
        resourceLinks: [
          {
            referenceId: `sha256:${"a".repeat(64)}`,
            name: "Plan evidence",
            mimeType: "text/markdown",
            scheme: "mcp",
          },
        ],
      },
    });
    harness.emit({
      type: "turn.proposed.completed",
      eventId: asEventId("evt-task-proposed-plan-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-task-1"),
      payload: {
        planMarkdown: "# Plan title",
      },
    });

    const thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) => activity.kind === "task.completed",
        ) &&
        entry.proposedPlans.some(
          (proposedPlan: ProviderRuntimeTestProposedPlan) =>
            proposedPlan.id === "plan:thread-1:turn:turn-task-1",
        ),
    );

    const started = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "evt-task-started",
    );
    const progress = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "evt-task-progress",
    );
    const completed = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "evt-task-completed",
    );

    const progressPayload =
      progress?.payload && typeof progress.payload === "object"
        ? (progress.payload as Record<string, unknown>)
        : undefined;
    const completedPayload =
      completed?.payload && typeof completed.payload === "object"
        ? (completed.payload as Record<string, unknown>)
        : undefined;

    expect(started?.kind).toBe("task.started");
    expect(started?.summary).toBe("Plan task started");
    expect(progress?.kind).toBe("task.progress");
    expect(progressPayload?.detail).toBe("Code reviewer is validating the desktop rollout chunks.");
    expect(progressPayload?.summary).toBe(
      "Code reviewer is validating the desktop rollout chunks.",
    );
    expect(completed?.kind).toBe("task.completed");
    expect(completedPayload?.detail).toBe("<proposed_plan>\n# Plan title\n</proposed_plan>");
    expect(completedPayload?.resourceLinks).toEqual([
      {
        referenceId: `sha256:${"a".repeat(64)}`,
        name: "Plan evidence",
        mimeType: "text/markdown",
        scheme: "mcp",
      },
    ]);
    expect(
      thread.proposedPlans.find(
        (entry: ProviderRuntimeTestProposedPlan) => entry.id === "plan:thread-1:turn:turn-task-1",
      )?.planMarkdown,
    ).toBe("# Plan title");
  });

  it("restores a restart-time Codex steer message id from exact accepted evidence", async () => {
    const harness = await createHarness({
      failOnCodexSteerAcceptanceEvidenceRead: true,
    });
    const threadId = asThreadId("thread-1");
    const turnId = asTurnId("turn-restarted-steer-accepted");
    const messageId = asMessageId("message-restarted-steer-accepted");
    const clientCorrelationId = buildCodexSteerClientCorrelationId(messageId);

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-restarted-steer-accepted-turn-started"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:01.000Z",
      threadId,
      turnId,
    });
    await waitForThread(harness.readModel, (thread) => thread.session?.activeTurnId === turnId);
    const steerReceipt = await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.steer",
        commandId: CommandId.make("cmd-restarted-steer-accepted-intent"),
        threadId,
        message: {
          messageId,
          role: "user",
          text: "sensitive steer text must not be copied into processing diagnostics",
          attachments: [],
        },
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch(
        buildCodexSteerAcceptedActivityCommand({
          threadId,
          turnId,
          messageId,
          intentSequence: steerReceipt.sequence,
          clientCorrelationId,
          createdAt: "2026-01-01T00:00:02.100Z",
        }),
      ),
    );
    expect(await harness.readPendingAcceptedSteerCount(threadId)).toBe(1);

    harness.emit({
      type: "task.progress",
      eventId: asEventId("evt-restarted-steer-accepted-processing"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:03.000Z",
      threadId,
      turnId,
      payload: {
        taskId: `codex-turn-steer-processing:${clientCorrelationId}`,
        description: "Codex observed the correlated user item after runtime recovery.",
        usage: {
          clientCorrelationId,
          providerUserMessageItemId: "provider-item-accepted",
        },
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some(
        (activity) => activity.id === "evt-restarted-steer-accepted-processing",
      ),
    );
    const activity = thread.activities.find(
      (candidate) => candidate.id === "evt-restarted-steer-accepted-processing",
    );
    expect(activity?.payload).toMatchObject({
      messageId,
      usage: {
        messageId,
        clientCorrelationId,
        providerUserMessageItemId: "provider-item-accepted",
      },
    });
    expect(JSON.stringify(activity?.payload)).not.toContain("sensitive steer text");
    await harness.drain();
    expect(await harness.readPendingAcceptedSteerCount(threadId)).toBe(0);
  });

  it("restores a restart-time Codex steer message id from an exact unsettled intent", async () => {
    const harness = await createHarness();
    const threadId = asThreadId("thread-1");
    const turnId = asTurnId("turn-restarted-steer-unsettled");
    const messageId = asMessageId("message-restarted-steer-unsettled");
    const clientCorrelationId = buildCodexSteerClientCorrelationId(messageId);

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-restarted-steer-unsettled-turn-started"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:01.000Z",
      threadId,
      turnId,
    });
    await waitForThread(harness.readModel, (thread) => thread.session?.activeTurnId === turnId);
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.steer",
        commandId: CommandId.make("cmd-restarted-steer-unsettled-intent"),
        threadId,
        message: {
          messageId,
          role: "user",
          text: "unsettled prompt remains only in the canonical message projection",
          attachments: [],
        },
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );
    expect(await harness.readUnsettledSteerIntentCount(threadId)).toBe(1);

    // Model a prior backend that durably appended exact provider progress but
    // crashed before its post-dispatch compact-ledger prune. Live ingestion
    // must correlate the current notification from the raw compact candidate
    // set instead of running startup's historical settled-evidence scan,
    // which would retire the candidate before the current activity can be
    // enriched and used for the exact post-dispatch prune.
    const historicalActivityId = "historical-restarted-steer-unsettled-processing";
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make(
          `provider:codex:${threadId}:${historicalActivityId}:thread-activity-append:${historicalActivityId}`,
        ),
        threadId,
        activity: {
          id: EventId.make(historicalActivityId),
          tone: "info",
          kind: "task.progress",
          summary: "Historical correlated processing evidence",
          payload: {
            taskId: `codex-turn-steer-processing:${clientCorrelationId}`,
            usage: { messageId, clientCorrelationId },
          },
          turnId,
          createdAt: "2026-01-01T00:00:02.500Z",
        },
        createdAt: "2026-01-01T00:00:02.500Z",
      }),
    );
    expect(await harness.readUnsettledSteerIntentCount(threadId)).toBe(1);

    harness.emit({
      type: "task.progress",
      eventId: asEventId("evt-restarted-steer-unsettled-processing"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:03.000Z",
      threadId,
      turnId,
      payload: {
        taskId: `codex-turn-steer-processing:${clientCorrelationId}`,
        description: "Codex observed the correlated user item after runtime recovery.",
        usage: {
          clientCorrelationId,
          providerUserMessageItemId: "provider-item-unsettled",
        },
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some(
        (activity) => activity.id === "evt-restarted-steer-unsettled-processing",
      ),
    );
    const activity = thread.activities.find(
      (candidate) => candidate.id === "evt-restarted-steer-unsettled-processing",
    );
    expect(activity?.payload).toMatchObject({
      messageId,
      usage: {
        messageId,
        clientCorrelationId,
        providerUserMessageItemId: "provider-item-unsettled",
      },
    });
    expect(JSON.stringify(activity?.payload)).not.toContain("unsettled prompt");
    await harness.drain();
    expect(await harness.readUnsettledSteerIntentCount(threadId)).toBe(0);
  });

  it("fails closed for unrelated, cross-thread, and task-token-mismatched Codex progress", async () => {
    const harness = await createHarness();
    const sourceThreadId = asThreadId("thread-1");
    const sourceTurnId = asTurnId("turn-restarted-steer-source");
    const sourceMessageId = asMessageId("message-restarted-steer-source");
    const sourceToken = buildCodexSteerClientCorrelationId(sourceMessageId);
    const unrelatedToken = buildCodexSteerClientCorrelationId("unrelated-message");

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-restarted-steer-source-turn-started"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:01.000Z",
      threadId: sourceThreadId,
      turnId: sourceTurnId,
    });
    await waitForThread(
      harness.readModel,
      (thread) => thread.session?.activeTurnId === sourceTurnId,
    );
    const steerReceipt = await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.steer",
        commandId: CommandId.make("cmd-restarted-steer-source-intent"),
        threadId: sourceThreadId,
        message: {
          messageId: sourceMessageId,
          role: "user",
          text: "source thread only",
          attachments: [],
        },
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch(
        buildCodexSteerAcceptedActivityCommand({
          threadId: sourceThreadId,
          turnId: sourceTurnId,
          messageId: sourceMessageId,
          intentSequence: steerReceipt.sequence,
          clientCorrelationId: sourceToken,
          createdAt: "2026-01-01T00:00:02.050Z",
        }),
      ),
    );

    const crossThreadId = asThreadId("thread-2");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-restarted-steer-cross-thread-create"),
        threadId: crossThreadId,
        projectId: asProjectId("project-1"),
        title: "Cross-thread correlation target",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt: "2026-01-01T00:00:02.100Z",
      }),
    );

    const events = [
      {
        eventId: asEventId("evt-restarted-steer-unrelated-token"),
        threadId: sourceThreadId,
        turnId: sourceTurnId,
        taskToken: unrelatedToken,
        usageToken: unrelatedToken,
      },
      {
        eventId: asEventId("evt-restarted-steer-conflicting-token"),
        threadId: sourceThreadId,
        turnId: sourceTurnId,
        taskToken: unrelatedToken,
        usageToken: sourceToken,
      },
      {
        eventId: asEventId("evt-restarted-steer-cross-thread-token"),
        threadId: crossThreadId,
        turnId: asTurnId("turn-restarted-steer-cross-thread"),
        taskToken: sourceToken,
        usageToken: sourceToken,
      },
    ] as const;
    for (const event of events) {
      harness.emit({
        type: "task.progress",
        eventId: event.eventId,
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:03.000Z",
        threadId: event.threadId,
        turnId: event.turnId,
        payload: {
          taskId: `codex-turn-steer-processing:${event.taskToken}`,
          description: "Untrusted correlation attempt.",
          usage: { clientCorrelationId: event.usageToken },
        },
      });
    }
    harness.emit({
      type: "task.progress",
      eventId: asEventId("evt-restarted-steer-forged-raw-message"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:03.000Z",
      threadId: sourceThreadId,
      turnId: sourceTurnId,
      payload: {
        taskId: `codex-turn-steer-processing:${sourceToken}`,
        description: "Provider attempted to supply Cafe's raw message identity.",
        usage: {
          clientCorrelationId: sourceToken,
          messageId: sourceMessageId,
        },
      },
    });
    await harness.drain();

    const snapshot = await harness.readModel();
    for (const event of events) {
      const activity = snapshot.threads
        .find((thread) => thread.id === event.threadId)
        ?.activities.find((candidate) => candidate.id === event.eventId);
      const payload = activity?.payload as Readonly<Record<string, unknown>> | undefined;
      const usage = payload?.usage as Readonly<Record<string, unknown>> | undefined;
      expect(payload?.messageId).toBeUndefined();
      expect(usage?.messageId).toBeUndefined();
    }
    const forgedActivity = snapshot.threads
      .find((thread) => thread.id === sourceThreadId)
      ?.activities.find((candidate) => candidate.id === "evt-restarted-steer-forged-raw-message");
    expect(forgedActivity?.payload).toMatchObject({
      usage: {
        clientCorrelationId: sourceToken,
        messageId: sourceMessageId,
      },
    });
    expect(await harness.readPendingAcceptedSteerCount(sourceThreadId)).toBe(1);
  });

  it("preserves structured subagent presentation across the durable task lifecycle", async () => {
    const harness = await createHarness();
    const startedAt = "2026-01-01T00:00:00.000Z";
    const privateNativeRoot = "00000000-0000-4000-8000-000000000948";
    const subagent = {
      threadId: "provider-child-audit",
      label: "Audit chat pipeline",
      objective: "Trace child activity into the parent work log",
      role: "explorer",
      status: "active" as const,
      startedAt,
    };

    harness.emit({
      type: "task.started",
      eventId: asEventId("evt-subagent-started"),
      provider: ProviderDriverKind.make("codex"),
      claudeSubagentHistorySessionId: privateNativeRoot,
      createdAt: startedAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-subagent-1"),
      payload: {
        taskId: "provider-child-audit",
        taskType: "subagent",
        description: subagent.objective,
        visibility: "visible",
        subagent,
      },
    });
    harness.emit({
      type: "task.progress",
      eventId: asEventId("evt-subagent-progress"),
      provider: ProviderDriverKind.make("codex"),
      claudeSubagentHistorySessionId: privateNativeRoot,
      createdAt: "2026-01-01T00:00:05.000Z",
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-subagent-1"),
      payload: {
        taskId: "provider-child-audit",
        description: "Mapped the ingestion boundary",
        visibility: "ambient",
        subagent,
      },
    });
    harness.emit({
      type: "task.completed",
      eventId: asEventId("evt-subagent-completed"),
      provider: ProviderDriverKind.make("codex"),
      claudeSubagentHistorySessionId: privateNativeRoot,
      createdAt: "2026-01-01T00:01:05.000Z",
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-subagent-1"),
      payload: {
        taskId: "provider-child-audit",
        status: "completed",
        summary: "Audit complete",
        visibility: "visible",
        subagent: { ...subagent, status: "completed" },
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) => activity.id === "evt-subagent-completed",
      ),
    );
    const activities = new Map<string, ProviderRuntimeTestActivity>(
      thread.activities.map((activity: ProviderRuntimeTestActivity) => [activity.id, activity]),
    );
    expect(activities.get("evt-subagent-started")).toMatchObject({
      summary: "Subagent started",
      payload: { detail: subagent.objective, visibility: "visible", subagent },
    });
    expect(activities.get("evt-subagent-progress")).toMatchObject({
      summary: "Subagent update",
      payload: { detail: "Mapped the ingestion boundary", visibility: "ambient", subagent },
    });
    expect(activities.get("evt-subagent-completed")).toMatchObject({
      summary: "Subagent completed",
      payload: {
        detail: "Audit complete",
        visibility: "visible",
        subagent: { ...subagent, status: "completed" },
      },
    });
    // Native history coordinates authorize server-side reads; they are not
    // renderer-visible task metadata on either provider's shared projection.
    expect(JSON.stringify(thread).includes(privateNativeRoot)).toBe(false);
  });

  it("persists exact stamped Claude workflow lifecycle digests without adding snapshot counters to billing", async () => {
    const recordAccounting = vi.fn(() => Effect.void);
    const harness = await createHarness({ recordAccounting });
    const provider = ProviderDriverKind.make("claudeAgent");
    const providerInstanceId = ProviderInstanceId.make("claudeAgent");
    const subagentRuntimeId = SubagentRuntimeId.make("10000000-0000-4000-8000-000000000001");
    const threadId = asThreadId("thread-1");
    const turnId = asTurnId("turn-workflow-persistence");
    const taskId = RuntimeTaskId.make("native-root");
    const createdAt = "2026-10-09T00:00:00.000Z";
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("workflow-runtime-binding"),
        threadId,
        createdAt,
        session: {
          threadId,
          providerName: provider,
          providerInstanceId,
          subagentRuntimeId,
          status: "ready",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: createdAt,
        },
      }),
    );
    const workflow = {
      runtimeId: subagentRuntimeId,
      providerInstanceId,
      name: "Independent review",
      phases: [{ index: 1, title: "Review" }],
      agents: [
        {
          index: 1,
          phaseIndex: 1,
          label: "Reviewer",
          model: "claude-fable-5-1",
          status: "running" as const,
          totalTokens: 120_000,
          durationMs: 45_000,
        },
      ],
    };
    const base = { provider, providerInstanceId, subagentRuntimeId, threadId, turnId, createdAt };
    const started = {
      ...base,
      type: "task.started" as const,
      eventId: asEventId("workflow-persist-start"),
      payload: { taskId, taskType: "local_workflow", description: "Workflow started", workflow },
    };
    harness.emit(started);
    harness.emit(started); // At-least-once journal replay remains idempotent.
    harness.emit({
      ...base,
      type: "task.progress",
      eventId: asEventId("workflow-persist-progress"),
      payload: { taskId, description: "Workflow updated", workflow },
    });
    harness.emit({
      ...base,
      type: "task.completed",
      eventId: asEventId("workflow-persist-completed"),
      payload: {
        taskId,
        status: "completed",
        workflow: {
          ...workflow,
          agents: [{ ...workflow.agents[0]!, status: "completed" }],
        },
      },
    });
    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some((activity) => activity.id === "workflow-persist-completed"),
    );
    const digest = `sha256:workflow:${createHash("sha256")
      .update(JSON.stringify([turnId, taskId, providerInstanceId, subagentRuntimeId]), "utf8")
      .digest("hex")}`;
    const rows = thread.activities.filter((activity) =>
      activity.id.startsWith("workflow-persist-"),
    );
    const payloads = rows.map(
      (activity) => activity.payload as Readonly<Record<string, unknown>> | undefined,
    );
    expect(rows.map((activity) => activity.kind)).toEqual([
      "task.started",
      "task.progress",
      "task.completed",
    ]);
    expect(payloads.map((value) => value?.workflowRetentionId)).toEqual([digest, digest, digest]);
    expect(payloads[0]?.workflow).toEqual(workflow);
    expect(payloads[1]?.workflow).toEqual(workflow);
    expect(payloads[2]?.workflow).toEqual({
      ...workflow,
      agents: [{ ...workflow.agents[0]!, status: "completed" }],
    });
    expect(
      await Effect.runPromise(harness.sql<{ readonly kind: string; readonly childId: string }>`
      SELECT kind, child_id AS "childId" FROM projection_subagent_lifecycle_sources
      WHERE thread_id = ${threadId} ORDER BY kind
    `),
    ).toEqual([
      { kind: "task.completed", childId: digest },
      { kind: "task.progress", childId: digest },
      { kind: "task.started", childId: digest },
    ]);
    expect(recordAccounting).not.toHaveBeenCalled();
  });

  it("does not retain workflow metadata borrowed from another query, account, or driver", async () => {
    const harness = await createHarness();
    const threadId = asThreadId("thread-1");
    const turnId = asTurnId("turn-workflow-borrowed");
    const providerInstanceId = ProviderInstanceId.make("claudeAgent");
    const subagentRuntimeId = SubagentRuntimeId.make("10000000-0000-4000-8000-000000000001");
    const workflow = {
      runtimeId: subagentRuntimeId,
      providerInstanceId,
      name: "Independent review",
    };
    for (const [index, overrides] of [
      {
        workflow: {
          ...workflow,
          runtimeId: SubagentRuntimeId.make("20000000-0000-4000-8000-000000000001"),
        },
      },
      { workflow: { ...workflow, providerInstanceId: ProviderInstanceId.make("claude-other") } },
      { workflow, subagentRuntimeId: undefined },
      { workflow, provider: ProviderDriverKind.make("codex") },
    ].entries()) {
      harness.emit({
        type: "task.progress",
        eventId: asEventId(`workflow-borrowed-${index}`),
        provider: overrides.provider ?? ProviderDriverKind.make("claudeAgent"),
        providerInstanceId,
        ...(index === 2 ? {} : { subagentRuntimeId }),
        threadId,
        turnId,
        createdAt: "2026-10-09T00:00:00.000Z",
        payload: {
          taskId: "native-root",
          description: "Ordinary task update",
          workflow: overrides.workflow,
        },
      });
    }
    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some((activity) => activity.id === "workflow-borrowed-3"),
    );
    const rows = thread.activities.filter((activity) =>
      activity.id.startsWith("workflow-borrowed-"),
    );
    expect(rows).toHaveLength(4);
    for (const row of rows) {
      expect(row.payload).not.toHaveProperty("workflow");
      expect(row.payload).not.toHaveProperty("workflowRetentionId");
      expect((row.payload as Readonly<Record<string, unknown>> | undefined)?.detail).toBe(
        "Ordinary task update",
      );
    }
    expect(
      await Effect.runPromise(harness.sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM projection_subagent_lifecycle_sources WHERE thread_id = ${threadId}
    `),
    ).toEqual([{ count: 0 }]);
  });

  it("counts a generic tool and task independently when their IDs happen to match", async () => {
    const harness = await createHarness();
    const threadId = asThreadId("thread-1");
    const provider = ProviderDriverKind.make("codex");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const subagentRuntimeId = SubagentRuntimeId.make("10000000-0000-4000-8000-000000000010");
    const createdAt = "2026-10-09T00:00:00.000Z";
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("generic-work-runtime-binding"),
        threadId,
        createdAt,
        session: {
          threadId,
          providerName: provider,
          providerInstanceId,
          subagentRuntimeId,
          status: "ready",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: createdAt,
        },
      }),
    );
    const base = {
      provider,
      providerInstanceId,
      subagentRuntimeId,
      threadId,
      turnId: asTurnId("independent-work"),
      createdAt,
    };
    const control = {
      taskId: "shared-id",
      runtimeId: subagentRuntimeId,
      capability: {
        providerInstanceId,
        taskGeneration: "00000000-0000-4000-8000-000000000002",
        canStop: true,
        canBackground: false,
      },
    };
    harness.emit({
      ...base,
      type: "item.started",
      eventId: asEventId("independent-item"),
      itemId: asItemId("shared-id"),
      payload: {
        itemType: "dynamic_tool_call",
        title: "Query",
        individualTaskControl: { ...control, taskId: "separate-control" },
      },
    });
    harness.emit({
      ...base,
      type: "task.started",
      eventId: asEventId("independent-task"),
      payload: { taskId: control.taskId, taskType: "local_bash", individualTaskControl: control },
    });
    await waitForThread(harness.readModel, (entry) =>
      entry.activities.some((activity) => activity.id === "independent-task"),
    );
    expect((await harness.readThreadShell(threadId))?.liveWork?.taskCount).toBe(2);
  });

  it("retains gemini-workflow-record workflows, deduplicates detached liveWork counts, and rejects unattributed or mismatched sources", async () => {
    const harness = await createHarness();
    const provider = ProviderDriverKind.make("gemini");
    const providerInstanceId = ProviderInstanceId.make("gemini");
    const subagentRuntimeId = SubagentRuntimeId.make("10000000-0000-4000-8000-000000000009");
    const threadId = asThreadId("thread-1");
    const turnId = asTurnId("turn-gemini-workflow");
    const callId = "call_gemini_wf";
    const taskId = RuntimeTaskId.make(callId);
    const createdAt = "2026-10-09T00:00:00.000Z";
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("gemini-wf-runtime-binding"),
        threadId,
        createdAt,
        session: {
          threadId,
          providerName: provider,
          providerInstanceId,
          subagentRuntimeId,
          status: "ready",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: createdAt,
        },
      }),
    );
    const workflow = {
      runtimeId: subagentRuntimeId,
      providerInstanceId,
      source: "gemini-workflow-record" as const,
      name: "Audit sections",
      phases: [{ index: 1, title: "Discovery" }],
      agents: [
        { index: 1, phaseIndex: 1, label: "auditor", model: "self", status: "running" as const },
      ],
    };
    const base = { provider, providerInstanceId, subagentRuntimeId, threadId, turnId, createdAt };

    // Detached ACP tool update followed by promoted Gemini workflow on the same callId.
    harness.emit({
      ...base,
      type: "item.updated",
      raw: { source: "acp.jsonrpc", method: "session/update", payload: {} },
      eventId: asEventId("gemini-wf-detached-tool"),
      itemId: RuntimeItemId.make(callId),
      payload: {
        itemType: "command_execution",
        status: "inProgress",
        title: "Run run_workflow",
        data: { geminiDetachedToolVersion: 1 },
      },
    });
    const detached = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some((activity) => activity.id === "gemini-wf-detached-tool"),
    );
    expect(
      detached.activities.find((activity) => activity.id === "gemini-wf-detached-tool")?.payload,
    ).toMatchObject({
      itemId: callId,
      geminiDetachedToolVersion: 1,
      nativeWorkRuntimeId: subagentRuntimeId,
    });
    expect((await harness.readThreadShell(threadId))?.liveWork?.taskCount).toBe(1);
    harness.emit({
      ...base,
      type: "task.started",
      eventId: asEventId("gemini-wf-start"),
      payload: { taskId, taskType: "workflow", description: "Audit sections", workflow },
    });
    await waitForThread(harness.readModel, (entry) =>
      entry.activities.some((activity) => activity.id === "gemini-wf-start"),
    );
    expect((await harness.readThreadShell(threadId))?.liveWork?.taskCount).toBe(1);

    // Mismatched source stamps are stripped: Gemini without source, Claude with gemini source.
    harness.emit({
      ...base,
      type: "task.progress",
      eventId: asEventId("gemini-wf-missing-source"),
      payload: {
        taskId: RuntimeTaskId.make("missing-source"),
        description: "Missing source",
        workflow: { runtimeId: subagentRuntimeId, providerInstanceId, name: "Spoofed" },
      },
    });
    harness.emit({
      ...base,
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      type: "task.progress",
      eventId: asEventId("claude-with-gemini-source"),
      payload: {
        taskId: RuntimeTaskId.make("claude-mismatch"),
        description: "Mismatched source",
        workflow: {
          runtimeId: subagentRuntimeId,
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          source: "gemini-workflow-record",
          name: "Spoofed",
        },
      },
    });
    harness.emit({
      ...base,
      type: "item.completed",
      raw: { source: "acp.jsonrpc", method: "session/update", payload: {} },
      eventId: asEventId("gemini-wf-tool-done"),
      itemId: RuntimeItemId.make(callId),
      payload: {
        itemType: "command_execution",
        status: "completed",
        title: "Run run_workflow",
        data: { geminiDetachedToolVersion: 1 },
      },
    });
    harness.emit({
      ...base,
      type: "task.completed",
      eventId: asEventId("gemini-wf-completed"),
      payload: {
        taskId,
        status: "completed",
        workflow: {
          ...workflow,
          agents: [{ ...workflow.agents[0]!, status: "completed" as const }],
        },
      },
    });
    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some((activity) => activity.id === "gemini-wf-completed"),
    );
    expect((await harness.readThreadShell(threadId))?.liveWork?.taskCount).toBe(0);
    const startRow = thread.activities.find((a) => a.id === "gemini-wf-start");
    expect((startRow?.payload as Record<string, unknown> | undefined)?.workflow).toEqual(workflow);
    expect((startRow?.payload as Record<string, unknown> | undefined)?.workflowRetentionId).toMatch(
      /^sha256:workflow:/u,
    );
    for (const id of ["gemini-wf-missing-source", "claude-with-gemini-source"]) {
      const row = thread.activities.find((a) => a.id === id);
      expect(row?.payload).not.toHaveProperty("workflow");
      expect(row?.payload).not.toHaveProperty("workflowRetentionId");
    }
  });

  it("does not reopen a settled root turn for ambient task visibility", async () => {
    const harness = await createHarness();
    const threadId = asThreadId("thread-1");
    const turnId = asTurnId("turn-ambient-settled");
    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-ambient-turn-started"),
      provider: ProviderDriverKind.make("claudeAgent"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId,
      turnId,
      payload: {},
    });
    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-ambient-turn-completed"),
      provider: ProviderDriverKind.make("claudeAgent"),
      createdAt: "2026-01-01T00:00:01.000Z",
      threadId,
      turnId,
      payload: { state: "completed" },
    });
    await waitForThread(harness.readModel, (thread) => thread.session?.status === "ready");

    harness.emit({
      type: "task.progress",
      eventId: asEventId("evt-ambient-late-progress"),
      provider: ProviderDriverKind.make("claudeAgent"),
      createdAt: "2026-01-01T00:00:02.000Z",
      threadId,
      turnId,
      payload: {
        taskId: "ambient-watcher",
        description: "Provider watcher is still running",
        visibility: "ambient",
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some((activity) => activity.id === "evt-ambient-late-progress"),
    );
    expect(thread.session?.status).toBe("ready");
    expect(thread.session?.activeTurnId).toBeNull();
    expect(
      thread.activities.find((activity) => activity.id === "evt-ambient-late-progress")?.payload,
    ).toMatchObject({ visibility: "ambient" });

    const runtimeId = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000228");
    const usage = {
      provider: "claudeAgent",
      messageId: "consumed-initial-input",
      intentSequence: 37,
      deliveryKind: "turn-start",
      providerInstanceId: "claudeAgent",
      subagentRuntimeId: runtimeId,
    };
    harness.emit({
      type: "task.progress",
      eventId: asEventId("evt-ambient-input-consumed"),
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      subagentRuntimeId: runtimeId,
      createdAt: "2026-01-01T00:00:03.000Z",
      threadId,
      turnId,
      payload: {
        taskId: `claude-turn-steer-processing:${"a".repeat(64)}`,
        description: "Claude began processing the submitted follow-up.",
        visibility: "ambient",
        usage,
      },
    });
    const consumed = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some((activity) => activity.id === "evt-ambient-input-consumed"),
    );
    expect(consumed.session?.status).toBe("ready");
    expect(consumed.session?.activeTurnId).toBeNull();
    expect(
      consumed.activities.find((activity) => activity.id === "evt-ambient-input-consumed"),
    ).toMatchObject({
      turnId,
      payload: {
        taskId: `claude-turn-steer-processing:${"a".repeat(64)}`,
        detail: "Claude began processing the submitted follow-up.",
        visibility: "ambient",
        nativeWorkRuntimeId: runtimeId,
        usage,
      },
    });
  });

  it("keeps visible Codex auth-recovery diagnostics separate from a settled turn", async () => {
    const harness = await createHarness();
    const threadId = asThreadId("thread-1");
    const turnId = asTurnId("turn-auth-recovery-settled");

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-auth-recovery-settled-turn-started"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId,
      turnId,
      payload: {},
    });
    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-auth-recovery-settled-turn-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:01.000Z",
      threadId,
      turnId,
      payload: { state: "completed" },
    });
    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "ready" &&
        thread.session.activeTurnId === null &&
        thread.latestTurn?.state === "completed",
    );

    const taskId = RuntimeTaskId.make("codex-auth-recovery-test-settled");
    harness.emit({
      type: "task.started",
      eventId: asEventId("evt-auth-recovery-settled-started"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:02.000Z",
      threadId,
      turnId,
      payload: {
        taskId,
        taskType: "provider-auth-recovery",
        description: "Codex is refreshing model-provider credentials.",
      },
    });
    harness.emit({
      type: "task.completed",
      eventId: asEventId("evt-auth-recovery-settled-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:03.000Z",
      threadId,
      turnId,
      payload: {
        taskId,
        status: "completed",
        summary: "Codex refreshed model-provider credentials.",
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some((activity) => activity.id === "evt-auth-recovery-settled-completed"),
    );
    expect(thread.session?.status).toBe("ready");
    expect(thread.session?.activeTurnId).toBeNull();
    expect(thread.latestTurn?.state).toBe("completed");
    expect(
      thread.activities.find((activity) => activity.id === "evt-auth-recovery-settled-started"),
    ).toMatchObject({
      kind: "task.started",
      summary: "provider-auth-recovery task started",
      payload: { taskId, taskType: "provider-auth-recovery" },
    });
    expect(
      thread.activities.find((activity) => activity.id === "evt-auth-recovery-settled-completed"),
    ).toMatchObject({
      kind: "task.completed",
      summary: "Task completed",
      payload: { taskId, status: "completed" },
    });
  });

  it("does not use visible Codex auth recovery to repair a falsely orphaned turn", async () => {
    const harness = await createHarness();
    const threadId = asThreadId("thread-1");
    const turnId = asTurnId("turn-auth-recovery-false-orphan");

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-auth-recovery-orphan-turn-started"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId,
      turnId,
    });
    await waitForThread(
      harness.readModel,
      (thread) => thread.session?.status === "running" && thread.session.activeTurnId === turnId,
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("server:test:auth-recovery-false-orphan-terminal"),
        threadId,
        session: {
          threadId,
          status: "interrupted",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: "Incorrect orphan repair",
          updatedAt: "2026-01-01T00:00:01.000Z",
        },
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );
    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "interrupted" &&
        thread.session.activeTurnId === null &&
        thread.latestTurn?.state === "interrupted",
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make("server:test:auth-recovery-false-orphan-marker"),
        threadId,
        activity: {
          id: EventId.make("activity-auth-recovery-false-orphan-marker"),
          tone: "error",
          kind: "runtime.warning",
          summary: "Provider turn interrupted by restart",
          payload: {
            message: "Provider turn interrupted by restart",
            detail: "Incorrect orphan repair",
            recovery: "orphaned-active-turn",
          },
          turnId,
          createdAt: "2026-01-01T00:00:01.000Z",
        },
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );
    harness.setProviderSession({
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      status: "running",
      runtimeMode: "approval-required",
      threadId,
      activeTurnId: turnId,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:02.000Z",
    });

    const taskId = RuntimeTaskId.make("codex-auth-recovery-test-orphan");
    harness.emit({
      type: "task.started",
      eventId: asEventId("evt-auth-recovery-orphan-started"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:02.000Z",
      threadId,
      turnId,
      payload: {
        taskId,
        taskType: "provider-auth-recovery",
        description: "Codex is refreshing model-provider credentials.",
      },
    });
    harness.emit({
      type: "task.completed",
      eventId: asEventId("evt-auth-recovery-orphan-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:03.000Z",
      threadId,
      turnId,
      payload: {
        taskId,
        status: "completed",
        summary: "Codex refreshed model-provider credentials.",
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some((activity) => activity.id === "evt-auth-recovery-orphan-completed"),
    );
    expect(thread.session?.status).toBe("interrupted");
    expect(thread.session?.activeTurnId).toBeNull();
    expect(thread.session?.lastError).toBe("Incorrect orphan repair");
    expect(thread.latestTurn?.state).toBe("interrupted");
    expect(
      thread.activities.find((activity) => activity.id === "evt-auth-recovery-orphan-started"),
    ).toMatchObject({
      kind: "task.started",
      payload: { taskId, taskType: "provider-auth-recovery" },
    });
    expect(
      thread.activities.find((activity) => activity.id === "evt-auth-recovery-orphan-completed"),
    ).toMatchObject({
      kind: "task.completed",
      payload: { taskId, status: "completed" },
    });
  });

  it("projects provider hook lifecycle into bounded work-log activities", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "hook.started",
      eventId: asEventId("evt-hook-started"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-hook-1"),
      payload: {
        hookId: "hook-1",
        hookName: "command hook",
        hookEvent: "postToolUse",
      },
    });

    harness.emit({
      type: "hook.completed",
      eventId: asEventId("evt-hook-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-hook-1"),
      payload: {
        hookId: "hook-1",
        outcome: "error",
        output: "Hook rejected the output because validation failed.",
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) => activity.id === "evt-hook-completed",
      ),
    );
    const started = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "evt-hook-started",
    );
    const completed = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "evt-hook-completed",
    );
    const completedPayload =
      completed?.payload && typeof completed.payload === "object"
        ? (completed.payload as Record<string, unknown>)
        : undefined;

    expect(started?.kind).toBe("hook.started");
    expect(started?.summary).toBe("command hook started");
    expect(started?.turnId).toBe("turn-hook-1");
    expect(completed?.kind).toBe("hook.completed");
    expect(completed?.tone).toBe("error");
    expect(completed?.summary).toBe("Hook failed");
    expect(completedPayload?.detail).toBe("Hook rejected the output because validation failed.");
  });

  it("projects structured user input request and resolution as thread activities", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "user-input.requested",
      eventId: asEventId("evt-user-input-requested"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-user-input"),
      requestId: ApprovalRequestId.make("req-user-input-1"),
      payload: {
        isBlocking: false,
        questions: [
          {
            id: "sandbox_mode",
            header: "Sandbox",
            question: "Which mode should be used?",
            options: [
              {
                label: "workspace-write",
                description: "Allow workspace writes only",
              },
            ],
          },
        ],
      },
    });

    harness.emit({
      type: "user-input.resolved",
      eventId: asEventId("evt-user-input-resolved"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-user-input"),
      requestId: ApprovalRequestId.make("req-user-input-1"),
      payload: {
        answers: {
          sandbox_mode: "workspace-write",
        },
        autoResolved: true,
      },
    });

    const thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) => activity.kind === "user-input.requested",
        ) &&
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) => activity.kind === "user-input.resolved",
        ),
    );

    const requested = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "evt-user-input-requested",
    );
    expect(requested?.kind).toBe("user-input.requested");
    expect(requested?.payload).toMatchObject({ isBlocking: false });

    const resolved = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "evt-user-input-resolved",
    );
    const resolvedPayload =
      resolved?.payload && typeof resolved.payload === "object"
        ? (resolved.payload as Record<string, unknown>)
        : undefined;
    expect(resolved?.kind).toBe("user-input.resolved");
    expect(resolved?.summary).toBe("User input continued automatically");
    expect(resolvedPayload?.answers).toEqual({
      sandbox_mode: "workspace-write",
    });
    expect(resolvedPayload?.autoResolved).toBe(true);
  });

  it("projects native unanswered capability and explicit resolution separately from answers", async () => {
    const harness = await createHarness();
    const now = "2026-10-30T00:00:00.000Z";
    harness.emit({
      type: "user-input.requested",
      eventId: asEventId("unanswered-request"),
      provider: ProviderDriverKind.make("claudeAgent"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-unanswered"),
      requestId: ApprovalRequestId.make("request-unanswered"),
      payload: {
        questions: [{ id: "Later?", header: "Choice", question: "Later?", options: [] }],
        supportsUnanswered: true,
      },
    });
    harness.emit({
      type: "user-input.resolved",
      eventId: asEventId("unanswered-resolution"),
      provider: ProviderDriverKind.make("claudeAgent"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-unanswered"),
      requestId: ApprovalRequestId.make("request-unanswered"),
      payload: { answers: {}, unanswered: { "Later?": "dismissed" } },
    });
    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) => activity.id === "unanswered-resolution",
      ),
    );
    const requested = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "unanswered-request",
    );
    const resolved = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "unanswered-resolution",
    );
    expect(requested?.payload).toMatchObject({
      requestId: "request-unanswered",
      supportsUnanswered: true,
    });
    expect(resolved?.payload).toMatchObject({
      requestId: "request-unanswered",
      answers: {},
      unanswered: { "Later?": "dismissed" },
    });
    expect(resolved?.summary).toBe("User input submitted");
  });

  it("continues processing runtime events after a single event handler failure", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-invalid-delta"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-invalid"),
      itemId: asItemId("item-invalid"),
      payload: {
        streamKind: "assistant_text",
        delta: undefined,
      },
    } as unknown as ProviderRuntimeEvent);

    harness.emit({
      type: "runtime.error",
      eventId: asEventId("evt-runtime-error-after-failure"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-after-failure"),
      payload: {
        message: "runtime still processed",
      },
    });

    const thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.session?.status === "error" &&
        entry.session?.activeTurnId === null &&
        entry.session?.lastError === "runtime still processed",
    );
    expect(thread.session?.status).toBe("error");
    expect(thread.session?.lastError).toBe("runtime still processed");
  });

  it("persists independent projection_state cursors per daemonId without clobbering", async () => {
    let monotonicNowMs = 0;
    vi.spyOn(performance, "now").mockImplementation(() => monotonicNowMs);
    const harness = await createHarness({
      dispatchGate: (command, dispatch) => {
        if (command.type === "thread.session.set" && command.session.status === "ready") {
          // Cross one bounded work-turn budget on the second event so both
          // dirty daemon cursors flush deterministically regardless of host speed.
          monotonicNowMs += PROVIDER_PIPELINE_POLICY.workTurnMaxElapsedMs + 1;
        }
        return dispatch(command);
      },
    });
    const daemonAProjector = providerDaemonCursorProjector("1111222233334444");
    const daemonBProjector = providerDaemonCursorProjector("5555666677778888");
    const threadId = asThreadId("thread-1");

    harness.emit(
      attachProviderDaemonRuntimeEventCursor(
        {
          eventId: asEventId("evt-cursor-daemon-a"),
          type: "turn.started",
          provider: ProviderDriverKind.make("codex"),
          createdAt: "2026-01-01T00:00:01.000Z",
          threadId,
          turnId: asTurnId("turn-cursor-a"),
          payload: {},
        },
        7,
        daemonAProjector,
      ),
    );
    harness.emit(
      attachProviderDaemonRuntimeEventCursor(
        {
          eventId: asEventId("evt-cursor-daemon-b"),
          type: "turn.completed",
          provider: ProviderDriverKind.make("codex"),
          createdAt: "2026-01-01T00:00:02.000Z",
          threadId,
          turnId: asTurnId("turn-cursor-a"),
          payload: { state: "completed" },
        },
        3,
        daemonBProjector,
      ),
    );
    await harness.drain();

    const rows = await Effect.runPromise(
      harness.sql<{ readonly projector: string; readonly lastAppliedSequence: number }>`
        SELECT projector, last_applied_sequence AS "lastAppliedSequence"
        FROM projection_state
        WHERE projector IN (${daemonAProjector}, ${daemonBProjector})
        ORDER BY projector ASC
      `,
    );
    expect(rows).toEqual([
      { projector: daemonAProjector, lastAppliedSequence: 7 },
      { projector: daemonBProjector, lastAppliedSequence: 3 },
    ]);
  });
});
