import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  FollowUpQueueItemId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderRuntimeEvent,
  ScheduledFollowupId,
  ThreadId,
  TurnId,
} from "@cafecode/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { ServerConfig } from "../../config.ts";
import { BehaviorPlugins } from "../../behaviorPlugins/BehaviorPlugins.ts";
import { testPolicyCatalog } from "../promptAdmission.testSupport.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../../persistence/Layers/OrchestrationEventStore.ts";
import { SqlitePersistenceTest } from "../../persistence/Sqlite.test.fixture.ts";
import { readThreadFollowUpState } from "../../persistence/threadFollowUpQueue.ts";
import { RepositoryIdentityResolverLive } from "../../project/Layers/RepositoryIdentityResolver.ts";
import type { ProviderInstance } from "../../provider/ProviderDriver.ts";
import { ProviderInstanceRegistry } from "../../provider/Services/ProviderInstanceRegistry.ts";
import { ProviderRegistry } from "../../provider/Services/ProviderRegistry.ts";
import { ProviderService } from "../../provider/Services/ProviderService.ts";
import { verifyScheduledFollowUpDispatch } from "../../scheduledFollowups/authorization.ts";
import { makeScheduledFollowups } from "../../scheduledFollowups/service.ts";
import { getThreadSecretsStore } from "../../secrets/store.ts";
import { seedScheduledFollowUp } from "../scheduledFollowUp.testSupport.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import { FollowUpQueueReactor } from "../Services/FollowUpQueueReactor.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import { FollowUpQueueReactorLive } from "./FollowUpQueueReactor.ts";
import { OrchestrationEngineLive } from "./OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "./ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./ProjectionSnapshotQuery.ts";

const INSTANCE_ID = ProviderInstanceId.make("codex");
const DISABLED_INSTANCE_ID = ProviderInstanceId.make("codex-disabled");

function makeFakeInstance(options: {
  readonly instanceId: ProviderInstanceId;
  readonly enabled: boolean;
  readonly driver?: "codex" | "claudeAgent" | "gemini";
  readonly cafeSecrets?: boolean;
}): ProviderInstance {
  return {
    instanceId: options.instanceId,
    driverKind: ProviderDriverKind.make(options.driver ?? "codex"),
    enabled: options.enabled,
    ...(options.driver === "gemini"
      ? {
          snapshot: {
            getCurrentSnapshot: Effect.succeed({
              instanceId: options.instanceId,
              driver: ProviderDriverKind.make("gemini"),
              enabled: options.enabled,
              installed: true,
              version: "1.5.28",
              status: "ready",
              auth: { status: "authenticated" },
              checkedAt: "2026-11-10T00:00:00.000Z",
              models: [],
              slashCommands: [],
              skills: [],
              runtimeCapabilities: {
                liveSteer: "supported",
                threadGoals: "unsupported",
                ...(options.cafeSecrets !== undefined ? { cafeSecrets: options.cafeSecrets } : {}),
              },
            }),
          },
        }
      : {}),
  } as unknown as ProviderInstance;
}

function makeReactorTestLayer(options?: { readonly instances?: readonly ProviderInstance[] }) {
  const instances = options?.instances ?? [
    makeFakeInstance({ instanceId: INSTANCE_ID, enabled: true }),
    makeFakeInstance({ instanceId: DISABLED_INSTANCE_ID, enabled: false }),
  ];

  const baseLayer = OrchestrationProjectionSnapshotQueryLive.pipe(
    Layer.provideMerge(
      OrchestrationEngineLive.pipe(
        Layer.provide(OrchestrationProjectionSnapshotQueryLive),
        Layer.provide(OrchestrationProjectionPipelineLive),
      ),
    ),
    Layer.provideMerge(OrchestrationProjectionPipelineLive),
    Layer.provideMerge(OrchestrationEventStoreLive),
    Layer.provideMerge(OrchestrationCommandReceiptRepositoryLive),
    Layer.provideMerge(RepositoryIdentityResolverLive),
    Layer.provideMerge(SqlitePersistenceTest),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-follow-up-reactor-test-" }),
    ),
    Layer.provideMerge(NodeServices.layer),
  );

  const mockProviderLayer = Layer.effect(
    ProviderService,
    Effect.gen(function* () {
      const pubsub = yield* PubSub.unbounded<ProviderRuntimeEvent>();
      return ProviderService.of({
        streamEvents: Stream.fromPubSub(pubsub),
        listSessions: () => Effect.succeed([]),
      } as never);
    }),
  );

  const mockRegistryLayer = Layer.mock(ProviderInstanceRegistry)({
    getInstance: (instanceId) =>
      Effect.succeed(instances.find((entry) => entry.instanceId === instanceId)),
  });

  const deps = Layer.mergeAll(baseLayer, mockProviderLayer, mockRegistryLayer);
  return FollowUpQueueReactorLive.pipe(Layer.provideMerge(deps));
}

const seedProjectAndThread = Effect.fn("seedProjectAndThread")(function* (input: {
  readonly threadId: ThreadId;
  readonly projectId?: ProjectId;
  readonly instanceId?: ProviderInstanceId;
  readonly createdAt?: string;
}) {
  const engine = yield* OrchestrationEngineService;
  const projectId = input.projectId ?? ProjectId.make(`project-${input.threadId}`);
  const instanceId = input.instanceId ?? INSTANCE_ID;
  const createdAt = input.createdAt ?? "2026-11-10T00:00:00.000Z";

  yield* engine.dispatch({
    type: "project.create",
    commandId: CommandId.make(`cmd-project-${input.threadId}`),
    projectId,
    title: "Reactor Project",
    workspaceRoot: `/tmp/${projectId}`,
    createdAt,
  });
  yield* engine.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`cmd-thread-${input.threadId}`),
    threadId: input.threadId,
    projectId,
    title: "Reactor Thread",
    modelSelection: { instanceId, model: "gpt-5-codex" },
    runtimeMode: "full-access",
    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    branch: null,
    worktreePath: null,
    createdAt,
  });
});

const settleReactorUntil = Effect.fn("settleReactorUntil")(function* <A, E = never, R = never>(
  predicate: Effect.Effect<A | null, E, R>,
  maxAttempts = 40,
) {
  const reactor = yield* FollowUpQueueReactor;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    yield* Effect.yieldNow;
    yield* reactor.drain;
    const matched = yield* predicate;
    if (matched !== null) {
      return matched;
    }
    yield* Effect.sleep("10 millis");
  }
  return assert.fail("Timed out waiting for FollowUpQueueReactor condition");
});

const startTurn = Effect.fn("startTurn")(function* (input: {
  readonly threadId: ThreadId;
  readonly turnId: TurnId;
  readonly messageId: MessageId;
  readonly text: string;
  readonly occurredAt: string;
  readonly commandSuffix: string;
}) {
  const engine = yield* OrchestrationEngineService;
  yield* engine.dispatch({
    type: "thread.turn.start",
    commandId: CommandId.make(`cmd-start-${input.commandSuffix}`),
    threadId: input.threadId,
    message: {
      messageId: input.messageId,
      role: "user",
      text: input.text,
      attachments: [],
    },
    runtimeMode: "full-access",
    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    createdAt: input.occurredAt,
  });
  yield* engine.dispatch({
    type: "thread.session.set",
    commandId: CommandId.make(`cmd-session-running-${input.commandSuffix}`),
    threadId: input.threadId,
    session: {
      threadId: input.threadId,
      status: "running",
      providerName: "codex",
      providerInstanceId: INSTANCE_ID,
      runtimeMode: "full-access",
      activeTurnId: input.turnId,
      lastError: null,
      updatedAt: input.occurredAt,
    },
    createdAt: input.occurredAt,
  });
});

const finishTurn = Effect.fn("finishTurn")(function* (input: {
  readonly threadId: ThreadId;
  readonly turnId: TurnId;
  readonly completedAt: string;
  readonly commandSuffix: string;
}) {
  const engine = yield* OrchestrationEngineService;
  yield* engine.dispatch({
    type: "thread.turn.diff.complete",
    commandId: CommandId.make(`cmd-diff-${input.commandSuffix}`),
    threadId: input.threadId,
    turnId: input.turnId,
    checkpointTurnCount: 1,
    checkpointRef: `refs/cafe/checkpoints/${input.turnId}` as never,
    status: "ready",
    files: [],
    completedAt: input.completedAt,
    createdAt: input.completedAt,
  });
  yield* engine.dispatch({
    type: "thread.session.set",
    commandId: CommandId.make(`cmd-session-ready-${input.commandSuffix}`),
    threadId: input.threadId,
    session: {
      threadId: input.threadId,
      status: "ready",
      providerName: "codex",
      providerInstanceId: INSTANCE_ID,
      runtimeMode: "full-access",
      activeTurnId: null,
      lastError: null,
      updatedAt: input.completedAt,
    },
    createdAt: input.completedAt,
  });
});

describe("FollowUpQueueReactor", () => {
  it.live(
    "enqueues while running without receipt poisoning and auto-dispatches FIFO when turns settle",
    () =>
      Effect.gen(function* () {
        const engine = yield* OrchestrationEngineService;
        const snapshotQuery = yield* ProjectionSnapshotQuery;
        const reactor = yield* FollowUpQueueReactor;
        yield* Scope.Scope;

        yield* reactor.start();
        const threadId = ThreadId.make("reactor-fifo-thread");
        yield* seedProjectAndThread({ threadId });

        const turn1 = TurnId.make("turn-1");
        yield* startTurn({
          threadId,
          turnId: turn1,
          messageId: MessageId.make("msg-initial"),
          text: "Initial turn",
          occurredAt: "2026-11-10T00:00:01.000Z",
          commandSuffix: "fifo-1",
        });

        const fu1 = FollowUpQueueItemId.make("fu-fifo-1");
        const fu2 = FollowUpQueueItemId.make("fu-fifo-2");
        yield* engine.dispatch({
          type: "thread.follow-up.enqueue",
          commandId: CommandId.make("cmd-enq-fifo-1"),
          threadId,
          itemId: fu1,
          promptText: "First queued prompt",
          attachments: [],
          modelSelection: { instanceId: INSTANCE_ID, model: "gpt-5-codex" },
          runtimeMode: "full-access",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          createdAt: "2026-11-10T00:00:02.000Z",
        });
        yield* engine.dispatch({
          type: "thread.follow-up.enqueue",
          commandId: CommandId.make("cmd-enq-fifo-2"),
          threadId,
          itemId: fu2,
          promptText: "Second queued prompt",
          attachments: [],
          modelSelection: { instanceId: INSTANCE_ID, model: "gpt-5-codex" },
          runtimeMode: "full-access",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          createdAt: "2026-11-10T00:00:03.000Z",
        });

        // Reactor drains while busy: neither item should dispatch or get blocked/poisoned.
        yield* Effect.yieldNow;
        yield* reactor.drain;
        const whileBusy = yield* snapshotQuery.getSnapshot();
        const busyThread = whileBusy.threads.find((entry) => entry.id === threadId);
        assert.deepEqual(
          busyThread?.queuedFollowUps?.map((item) => item.id),
          [fu1, fu2],
        );

        // Finishing turn 1 dispatches only fu1 (turn-start leaves latestTurn pending until diff/session settle).
        yield* finishTurn({
          threadId,
          turnId: turn1,
          completedAt: "2026-11-10T00:00:04.000Z",
          commandSuffix: "fifo-1",
        });

        const afterFu1 = yield* settleReactorUntil(
          snapshotQuery.getSnapshot().pipe(
            Effect.map((snap) => {
              const thread = snap.threads.find((entry) => entry.id === threadId);
              const remaining = thread?.queuedFollowUps ?? [];
              const dispatched = thread?.messages.some((m) => m.id === MessageId.make(fu1));
              return thread && dispatched && remaining.length === 1 ? thread : null;
            }),
          ),
        );
        assert.deepEqual(
          afterFu1.queuedFollowUps?.map((item) => item.id),
          [fu2],
        );

        // Complete fu1's promoted turn, then fu2 auto-dispatches cleanly.
        const turn2 = TurnId.make("turn-2");
        yield* engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("cmd-session-running-fifo-2"),
          threadId,
          session: {
            threadId,
            status: "running",
            providerName: "codex",
            providerInstanceId: INSTANCE_ID,
            runtimeMode: "full-access",
            activeTurnId: turn2,
            lastError: null,
            updatedAt: "2026-11-10T00:00:05.000Z",
          },
          pendingMessageId: MessageId.make(fu1),
          createdAt: "2026-11-10T00:00:05.000Z",
        });
        yield* finishTurn({
          threadId,
          turnId: turn2,
          completedAt: "2026-11-10T00:00:06.000Z",
          commandSuffix: "fifo-2",
        });

        const afterFu2 = yield* settleReactorUntil(
          snapshotQuery.getSnapshot().pipe(
            Effect.map((snap) => {
              const thread = snap.threads.find((entry) => entry.id === threadId);
              const dispatched = thread?.messages.some((m) => m.id === MessageId.make(fu2));
              return thread && dispatched && (thread.queuedFollowUps?.length ?? 0) === 0
                ? thread
                : null;
            }),
          ),
        );
        assert.isUndefined(afterFu2.queuedFollowUps);
      }).pipe(Effect.scoped, Effect.provide(makeReactorTestLayer())),
  );

  it.live(
    "wakes a queued prompt when SQL settles a scheduled turn after the last native event",
    () =>
      Effect.gen(function* () {
        const engine = yield* OrchestrationEngineService;
        const reactor = yield* FollowUpQueueReactor;
        const sql = yield* SqlClient.SqlClient;
        const scheduler = yield* makeScheduledFollowups.pipe(
          Effect.provide(Layer.mock(ProviderRegistry)({ getProviders: Effect.succeed([]) })),
        );
        const threadId = ThreadId.make("reactor-scheduled");
        const modelSelection = { instanceId: INSTANCE_ID, model: "gpt-5-codex" };
        yield* seedProjectAndThread({ threadId });
        const scheduled = yield* seedScheduledFollowUp(sql, {
          threadId,
          modelSelection,
          createdAt: "2026-11-10T00:00:01.000Z",
        });
        const { sequence } = yield* engine.dispatch(scheduled);
        const [intent] = yield* engine.readEvents(sequence - 1, 1).pipe(Stream.runCollect);
        if (intent?.type !== "thread.turn-start-requested")
          return assert.fail("Missing scheduled intent");
        assert.isTrue(yield* verifyScheduledFollowUpDispatch(intent));
        const turnId = TurnId.make("native-scheduled");
        yield* engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("server:scheduled-running"),
          threadId,
          session: {
            threadId,
            status: "running",
            providerName: "codex",
            providerInstanceId: INSTANCE_ID,
            runtimeMode: "full-access",
            activeTurnId: turnId,
            lastError: null,
            updatedAt: "2026-11-10T00:00:02.000Z",
          },
          pendingMessageId: scheduled.message.messageId,
          createdAt: "2026-11-10T00:00:02.000Z",
        });
        // Pausing future occurrences cannot cancel or bypass the accepted one.
        const guard = scheduled.scheduledFollowUp!;
        yield* scheduler.setStatus({
          threadId,
          id: ScheduledFollowupId.make(guard.scheduleId),
          expectedRevision: guard.revision,
          state: "paused",
        });
        const itemId = FollowUpQueueItemId.make("after-scheduled-turn");
        yield* engine.dispatch({
          type: "thread.follow-up.enqueue",
          commandId: CommandId.make("enqueue-after-scheduled"),
          threadId,
          itemId,
          promptText: "After the scheduled run",
          attachments: [],
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          createdAt: "2026-11-10T00:00:03.000Z",
        });
        yield* finishTurn({
          threadId,
          turnId,
          completedAt: "2026-11-10T00:00:04.000Z",
          commandSuffix: "scheduled",
        });

        // Subscribe only after completion. The startup pass must observe the
        // SQL barrier, with no provider or domain events left to wake it.
        yield* reactor.start();
        yield* reactor.drain;
        assert.deepEqual(
          (yield* readThreadFollowUpState(sql, threadId)).items.map((item) => item.id),
          [itemId],
        );
        yield* scheduler.tick;
        yield* reactor.drain;
        yield* scheduler.tick;
        yield* reactor.drain;
        assert.deepEqual((yield* readThreadFollowUpState(sql, threadId)).items, []);
        const events = yield* engine.readEvents(sequence).pipe(Stream.runCollect);
        const starts = events.flatMap((event) =>
          event.type === "thread.turn-start-requested" ? [event.payload.messageId] : [],
        );
        assert.deepEqual(starts, [MessageId.make(itemId)]);
        const [run] = yield* sql<{
          state: string;
        }>`SELECT state FROM scheduled_followup_runs WHERE id = ${guard.runId}`;
        assert.strictEqual(run?.state, "completed");
      }).pipe(Effect.scoped, Effect.provide(makeReactorTestLayer())),
  );

  it.live("recovers pre-existing persisted SQLite queue items during startup scan", () =>
    Effect.gen(function* () {
      const engine = yield* OrchestrationEngineService;
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const reactor = yield* FollowUpQueueReactor;

      const threadId = ThreadId.make("reactor-startup-thread");
      yield* seedProjectAndThread({ threadId });
      const fuStartup = FollowUpQueueItemId.make("fu-startup-1");

      // Enqueue before starting FollowUpQueueReactor so streamEvents misses the initial enqueue.
      yield* engine.dispatch({
        type: "thread.follow-up.enqueue",
        commandId: CommandId.make("cmd-startup-enq"),
        threadId,
        itemId: fuStartup,
        promptText: "Startup recovery item",
        attachments: [],
        modelSelection: { instanceId: INSTANCE_ID, model: "gpt-5-codex" },
        runtimeMode: "full-access",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        createdAt: "2026-11-10T00:00:01.000Z",
      });

      yield* reactor.start();
      const threadAfterStart = yield* settleReactorUntil(
        snapshotQuery.getSnapshot().pipe(
          Effect.map((snap) => {
            const thread = snap.threads.find((entry) => entry.id === threadId);
            return thread?.messages.some((m) => m.id === MessageId.make(fuStartup)) ? thread : null;
          }),
        ),
      );
      assert.isUndefined(threadAfterStart.queuedFollowUps);
    }).pipe(Effect.scoped, Effect.provide(makeReactorTestLayer())),
  );

  it.live(
    "pauses on manual Stop and resumes via thread.follow-up.resume, while send-now interrupt-and-send preserves queue and prioritizes target",
    () =>
      Effect.gen(function* () {
        const engine = yield* OrchestrationEngineService;
        const snapshotQuery = yield* ProjectionSnapshotQuery;
        const reactor = yield* FollowUpQueueReactor;

        yield* reactor.start();
        const threadId = ThreadId.make("reactor-pause-resume-thread");
        yield* seedProjectAndThread({ threadId });

        const turn1 = TurnId.make("turn-stop-1");
        yield* startTurn({
          threadId,
          turnId: turn1,
          messageId: MessageId.make("msg-stop-1"),
          text: "Running before stop",
          occurredAt: "2026-11-10T00:00:01.000Z",
          commandSuffix: "stop-1",
        });

        const fu1 = FollowUpQueueItemId.make("fu-stop-1");
        const fu2 = FollowUpQueueItemId.make("fu-stop-2");
        yield* engine.dispatch({
          type: "thread.follow-up.enqueue",
          commandId: CommandId.make("cmd-stop-enq-1"),
          threadId,
          itemId: fu1,
          promptText: "First behind stop",
          attachments: [],
          modelSelection: { instanceId: INSTANCE_ID, model: "gpt-5-codex" },
          runtimeMode: "full-access",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          createdAt: "2026-11-10T00:00:02.000Z",
        });
        yield* engine.dispatch({
          type: "thread.follow-up.enqueue",
          commandId: CommandId.make("cmd-stop-enq-2"),
          threadId,
          itemId: fu2,
          promptText: "Second promoted via send-now",
          attachments: [],
          modelSelection: { instanceId: INSTANCE_ID, model: "gpt-5-codex" },
          runtimeMode: "full-access",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          createdAt: "2026-11-10T00:00:03.000Z",
        });

        // Manual Stop interrupts without preserveFollowUpQueue -> pauses queue.
        yield* engine.dispatch({
          type: "thread.turn.interrupt",
          commandId: CommandId.make("cmd-manual-stop"),
          threadId,
          turnId: turn1,
          createdAt: "2026-11-10T00:00:04.000Z",
        });
        yield* finishTurn({
          threadId,
          turnId: turn1,
          completedAt: "2026-11-10T00:00:05.000Z",
          commandSuffix: "stop-1",
        });

        yield* Effect.yieldNow;
        yield* reactor.drain;
        const pausedSnap = yield* snapshotQuery.getSnapshot();
        const pausedThread = pausedSnap.threads.find((entry) => entry.id === threadId);
        assert.equal(pausedThread?.followUpQueuePaused, true);
        assert.deepEqual(
          pausedThread?.queuedFollowUps?.map((item) => item.id),
          [fu1, fu2],
        );

        // Resume triggers dispatch of fu1, then promote fu2 with send-now interrupt-and-send while fu1 runs.
        yield* engine.dispatch({
          type: "thread.follow-up.resume",
          commandId: CommandId.make("cmd-manual-resume"),
          threadId,
          resumedAt: "2026-11-10T00:00:06.000Z",
        });
        yield* settleReactorUntil(
          snapshotQuery.getSnapshot().pipe(
            Effect.map((snap) => {
              const thread = snap.threads.find((entry) => entry.id === threadId);
              return thread?.messages.some((m) => m.id === MessageId.make(fu1)) ? thread : null;
            }),
          ),
        );

        // Re-enqueue fu3 behind fu2 while fu1's turn is running, then send-now interrupt-and-send fu3.
        const turn2 = TurnId.make("turn-stop-2");
        yield* engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("cmd-session-running-stop-2"),
          threadId,
          session: {
            threadId,
            status: "running",
            providerName: "codex",
            providerInstanceId: INSTANCE_ID,
            runtimeMode: "full-access",
            activeTurnId: turn2,
            lastError: null,
            updatedAt: "2026-11-10T00:00:07.000Z",
          },
          pendingMessageId: MessageId.make(fu1),
          createdAt: "2026-11-10T00:00:07.000Z",
        });

        const fu3 = FollowUpQueueItemId.make("fu-stop-3");
        yield* engine.dispatch({
          type: "thread.follow-up.enqueue",
          commandId: CommandId.make("cmd-stop-enq-3"),
          threadId,
          itemId: fu3,
          promptText: "Third promoted first",
          attachments: [],
          modelSelection: { instanceId: INSTANCE_ID, model: "gpt-5-codex" },
          runtimeMode: "full-access",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          createdAt: "2026-11-10T00:00:08.000Z",
        });

        yield* engine.dispatch({
          type: "thread.follow-up.send-now",
          commandId: CommandId.make("cmd-send-now-interrupt"),
          threadId,
          itemId: fu3,
          expectedRevision: 1,
          mode: "interrupt-and-send",
          createdAt: "2026-11-10T00:00:09.000Z",
        });

        const prioritizedSnap = yield* snapshotQuery.getSnapshot();
        const prioritizedThread = prioritizedSnap.threads.find((entry) => entry.id === threadId);
        assert.isUndefined(prioritizedThread?.followUpQueuePaused);
        assert.deepEqual(
          prioritizedThread?.queuedFollowUps?.map((item) => item.id),
          [fu3, fu2],
        );

        yield* finishTurn({
          threadId,
          turnId: turn2,
          completedAt: "2026-11-10T00:00:10.000Z",
          commandSuffix: "stop-2",
        });

        const afterPrioritizedDispatch = yield* settleReactorUntil(
          snapshotQuery.getSnapshot().pipe(
            Effect.map((snap) => {
              const thread = snap.threads.find((entry) => entry.id === threadId);
              return thread?.messages.some((m) => m.id === MessageId.make(fu3)) ? thread : null;
            }),
          ),
        );
        assert.deepEqual(
          afterPrioritizedDispatch.queuedFollowUps?.map((item) => item.id),
          [fu2],
        );
      }).pipe(Effect.scoped, Effect.provide(makeReactorTestLayer())),
  );

  it.live("respects edit holds and wakes on explicit hold release or connection disconnect", () =>
    Effect.gen(function* () {
      const engine = yield* OrchestrationEngineService;
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const reactor = yield* FollowUpQueueReactor;

      yield* reactor.start();
      const threadId = ThreadId.make("reactor-edit-hold-thread");
      yield* seedProjectAndThread({ threadId });

      const turn1 = TurnId.make("turn-hold-1");
      yield* startTurn({
        threadId,
        turnId: turn1,
        messageId: MessageId.make("msg-hold-init"),
        text: "Running while held",
        occurredAt: "2026-11-10T00:00:01.000Z",
        commandSuffix: "hold-1",
      });

      const fu1 = FollowUpQueueItemId.make("fu-hold-1");
      const fu2 = FollowUpQueueItemId.make("fu-hold-2");
      yield* engine.dispatch({
        type: "thread.follow-up.enqueue",
        commandId: CommandId.make("cmd-hold-enq-1"),
        threadId,
        itemId: fu1,
        promptText: "Held item 1",
        attachments: [],
        modelSelection: { instanceId: INSTANCE_ID, model: "gpt-5-codex" },
        runtimeMode: "full-access",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        createdAt: "2026-11-10T00:00:02.000Z",
      });
      yield* reactor.setEditHold("conn-a", threadId, fu1);

      yield* finishTurn({
        threadId,
        turnId: turn1,
        completedAt: "2026-11-10T00:00:03.000Z",
        commandSuffix: "hold-1",
      });
      yield* Effect.yieldNow;
      yield* reactor.drain;

      const stillHeld = yield* snapshotQuery.getSnapshot();
      assert.deepEqual(
        stillHeld.threads.find((t) => t.id === threadId)?.queuedFollowUps?.map((i) => i.id),
        [fu1],
      );

      // Explicit release wakes reactor and dispatches fu1.
      yield* reactor.setEditHold("conn-a", threadId, null);
      yield* settleReactorUntil(
        snapshotQuery.getSnapshot().pipe(
          Effect.map((snap) => {
            const thread = snap.threads.find((entry) => entry.id === threadId);
            return thread?.messages.some((m) => m.id === MessageId.make(fu1)) ? thread : null;
          }),
        ),
      );

      const turn2 = TurnId.make("turn-hold-2");
      yield* engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-running-hold-2"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: INSTANCE_ID,
          runtimeMode: "full-access",
          activeTurnId: turn2,
          lastError: null,
          updatedAt: "2026-11-10T00:00:04.000Z",
        },
        pendingMessageId: MessageId.make(fu1),
        createdAt: "2026-11-10T00:00:04.000Z",
      });
      yield* engine.dispatch({
        type: "thread.follow-up.enqueue",
        commandId: CommandId.make("cmd-hold-enq-2"),
        threadId,
        itemId: fu2,
        promptText: "Held item 2",
        attachments: [],
        modelSelection: { instanceId: INSTANCE_ID, model: "gpt-5-codex" },
        runtimeMode: "full-access",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        createdAt: "2026-11-10T00:00:05.000Z",
      });
      yield* reactor.setEditHold("conn-disconnect", threadId, fu2);
      yield* finishTurn({
        threadId,
        turnId: turn2,
        completedAt: "2026-11-10T00:00:06.000Z",
        commandSuffix: "hold-2",
      });
      yield* Effect.yieldNow;
      yield* reactor.drain;
      assert.deepEqual(
        (yield* snapshotQuery.getSnapshot()).threads
          .find((t) => t.id === threadId)
          ?.queuedFollowUps?.map((i) => i.id),
        [fu2],
      );

      // Connection disconnect releases hold and immediately wakes dispatch.
      yield* reactor.releaseConnectionEditHolds("conn-disconnect");
      const afterDisconnect = yield* settleReactorUntil(
        snapshotQuery.getSnapshot().pipe(
          Effect.map((snap) => {
            const thread = snap.threads.find((entry) => entry.id === threadId);
            return thread?.messages.some((m) => m.id === MessageId.make(fu2)) ? thread : null;
          }),
        ),
      );
      assert.isUndefined(afterDisconnect.queuedFollowUps);
    }).pipe(Effect.scoped, Effect.provide(makeReactorTestLayer())),
  );

  it.live("blocks a denied queue head once, retains FIFO and applies policy to Send now", () => {
    let catalog = testPolicyCatalog();
    return Effect.gen(function* () {
      const engine = yield* OrchestrationEngineService;
      const reactor = yield* FollowUpQueueReactor;
      const query = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("policy-queue");
      const head = FollowUpQueueItemId.make("policy-head");
      const tail = FollowUpQueueItemId.make("policy-tail");
      yield* seedProjectAndThread({ threadId });
      for (const itemId of [head, tail]) {
        yield* engine.dispatch({
          type: "thread.follow-up.enqueue",
          commandId: CommandId.make(`enqueue-${itemId}`),
          threadId,
          itemId,
          promptText: "Private follow-up",
          attachments: [],
          modelSelection: { instanceId: INSTANCE_ID, model: "gpt-5-codex" },
          runtimeMode: "full-access",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          createdAt: "2026-11-10T00:00:01.000Z",
        });
      }
      yield* reactor.start();
      const blocked = yield* settleReactorUntil(
        readThreadFollowUpState(sql, threadId).pipe(
          Effect.map((state) => (state.items[0]?.blockedCode ? state : null)),
        ),
      );
      assert.deepEqual(
        blocked.items.map((item) => item.id),
        [head, tail],
      );
      assert.equal(blocked.items[0]?.blockedCode, "policy-denied");
      assert.equal(blocked.items[0]?.blockedReason, "policy-denied:test-policy");
      assert.equal(blocked.items[1]?.blockedCode, null);
      for (let i = 0; i < 3; i++) {
        yield* reactor.requestEvaluation(threadId);
        yield* reactor.drain;
      }
      const attempts = yield* sql`SELECT status FROM orchestration_command_receipts
        WHERE command_id LIKE 'server:follow-up-dispatch:%' AND aggregate_id = ${threadId}`;
      assert.deepEqual(attempts, [{ status: "rejected" }]);
      const send = {
        type: "thread.follow-up.send-now",
        commandId: CommandId.make("policy-send-now"),
        threadId,
        itemId: head,
        expectedRevision: blocked.items[0]!.revision,
        mode: "auto",
        createdAt: "2026-11-10T00:00:02.000Z",
      } as const;
      const denied = yield* Effect.flip(engine.dispatch(send));
      assert.equal(denied._tag, "OrchestrationCommandInvariantError");
      assert.deepEqual(yield* readThreadFollowUpState(sql, threadId), blocked);
      assert.lengthOf((yield* query.getSnapshot()).threads[0]!.messages, 0);

      catalog = testPolicyCatalog({}, false);
      yield* engine.dispatch({ ...send, commandId: CommandId.make("policy-retry-send-now") });
      const thread = (yield* query.getSnapshot()).threads[0]!;
      assert.deepEqual(
        thread.messages.map((message) => message.id),
        [MessageId.make(head)],
      );
      assert.deepEqual(
        thread.queuedFollowUps?.map((item) => item.id),
        [tail],
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        makeReactorTestLayer().pipe(
          Layer.provide(Layer.mock(BehaviorPlugins)({ wake: () => {}, current: () => catalog })),
        ),
      ),
    );
  });

  it.live(
    "blocks head items when provider, Cafe Secrets, or attachments are unavailable and holds FIFO order",
    () =>
      Effect.gen(function* () {
        const engine = yield* OrchestrationEngineService;
        const snapshotQuery = yield* ProjectionSnapshotQuery;
        const reactor = yield* FollowUpQueueReactor;
        const sql = yield* SqlClient.SqlClient;
        const config = yield* ServerConfig;

        yield* reactor.start();

        // 1. Disabled provider blocks head without advancing item behind it.
        const disabledThread = ThreadId.make("reactor-block-provider");
        yield* seedProjectAndThread({ threadId: disabledThread });
        const fuBlockedProvider = FollowUpQueueItemId.make("fu-block-provider");
        const fuBehindProvider = FollowUpQueueItemId.make("fu-behind-provider");
        yield* engine.dispatch({
          type: "thread.follow-up.enqueue",
          commandId: CommandId.make("cmd-block-prov-1"),
          threadId: disabledThread,
          itemId: fuBlockedProvider,
          promptText: "Disabled provider",
          attachments: [],
          modelSelection: { instanceId: DISABLED_INSTANCE_ID, model: "gpt-5-codex" },
          runtimeMode: "full-access",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          createdAt: "2026-11-10T00:00:01.000Z",
        });
        yield* engine.dispatch({
          type: "thread.follow-up.enqueue",
          commandId: CommandId.make("cmd-block-prov-2"),
          threadId: disabledThread,
          itemId: fuBehindProvider,
          promptText: "Healthy behind disabled head",
          attachments: [],
          modelSelection: { instanceId: INSTANCE_ID, model: "gpt-5-codex" },
          runtimeMode: "full-access",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          createdAt: "2026-11-10T00:00:02.000Z",
        });

        const blockedProviderState = yield* settleReactorUntil(
          readThreadFollowUpState(sql, disabledThread).pipe(
            Effect.map((state) => (state.items[0]?.blockedCode !== null ? state : null)),
          ),
        );
        assert.equal(blockedProviderState.items[0]?.blockedCode, "provider-unavailable");
        assert.lengthOf(blockedProviderState.items, 2);

        // 2. Missing Cafe Secret reference in vault blocks with secrets-unavailable.
        const secretsThread = ThreadId.make("reactor-block-secrets");
        yield* seedProjectAndThread({ threadId: secretsThread });
        const prepared = yield* Effect.promise(() =>
          getThreadSecretsStore(config.secretsDir).prepare(
            secretsThread,
            "Check [sec:ephemeral-secret]",
          ),
        );
        const fuMissingSecret = FollowUpQueueItemId.make("fu-block-secret");
        yield* sql`DELETE FROM projection_thread_follow_ups WHERE thread_id = ${secretsThread}`;
        // Wipe the secret directory for this thread so the secret reference can no longer resolve.
        yield* engine.dispatch({
          type: "thread.follow-up.enqueue",
          commandId: CommandId.make("cmd-block-sec-1"),
          threadId: secretsThread,
          itemId: fuMissingSecret,
          promptText: prepared.text.replace(/[a-f0-9]{32}/, "00000000000000000000000000000000"),
          attachments: [],
          modelSelection: { instanceId: INSTANCE_ID, model: "gpt-5-codex" },
          runtimeMode: "full-access",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          createdAt: "2026-11-10T00:00:03.000Z",
        });
        const blockedSecretsState = yield* settleReactorUntil(
          snapshotQuery.getSnapshot().pipe(
            Effect.map((snap) => {
              const thread = snap.threads.find((entry) => entry.id === secretsThread);
              return thread?.queuedFollowUps?.[0]?.blockedCode ? thread : null;
            }),
          ),
        );
        assert.equal(blockedSecretsState.queuedFollowUps?.[0]?.blockedCode, "secrets-unavailable");

        // 3. Missing attachment commitment blocks with attachments-unavailable.
        const attachThread = ThreadId.make("reactor-block-attachments");
        yield* seedProjectAndThread({ threadId: attachThread });
        const fuMissingAttach = FollowUpQueueItemId.make("fu-block-attach");
        yield* engine.dispatch({
          type: "thread.follow-up.enqueue",
          commandId: CommandId.make("cmd-block-att-1"),
          threadId: attachThread,
          itemId: fuMissingAttach,
          promptText: "With attachment",
          attachments: [
            {
              type: "image",
              id: `${attachThread}-00000000-0000-4000-8000-000000000777`,
              name: "missing.png",
              mimeType: "image/png",
              sizeBytes: 12,
            },
          ] as never,
          modelSelection: { instanceId: INSTANCE_ID, model: "gpt-5-codex" },
          runtimeMode: "full-access",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          createdAt: "2026-11-10T00:00:04.000Z",
        });
        const blockedAttachState = yield* settleReactorUntil(
          snapshotQuery.getSnapshot().pipe(
            Effect.map((snap) => {
              const thread = snap.threads.find((entry) => entry.id === attachThread);
              return thread?.queuedFollowUps?.[0]?.blockedCode ? thread : null;
            }),
          ),
        );
        assert.equal(
          blockedAttachState.queuedFollowUps?.[0]?.blockedCode,
          "attachments-unavailable",
        );
      }).pipe(Effect.scoped, Effect.provide(makeReactorTestLayer())),
  );

  it.effect("gates queued Gemini Cafe Secret follow-ups on runtimeCapabilities.cafeSecrets", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig;
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const engine = yield* OrchestrationEngineService;
      const sql = yield* SqlClient.SqlClient;
      const reactor = yield* FollowUpQueueReactor;
      yield* reactor.start();

      const supportedGemini = ProviderInstanceId.make("gemini-supported");
      const unsupportedGemini = ProviderInstanceId.make("gemini-unsupported");
      const unconfirmedGemini = ProviderInstanceId.make("gemini-unconfirmed");

      // 1. Supported Gemini instance dispatches a secret-bearing follow-up cleanly.
      const supportedThread = ThreadId.make("reactor-gemini-secrets-supported");
      yield* seedProjectAndThread({ threadId: supportedThread, instanceId: supportedGemini });
      const supportedSecret = yield* Effect.promise(() =>
        getThreadSecretsStore(config.secretsDir).prepare(
          supportedThread,
          "Run with [sec:gemini-follow-up-secret]",
        ),
      );
      yield* engine.dispatch({
        type: "thread.follow-up.enqueue",
        commandId: CommandId.make("cmd-gemini-sec-supported"),
        threadId: supportedThread,
        itemId: FollowUpQueueItemId.make("fu-gemini-sec-supported"),
        promptText: supportedSecret.text,
        attachments: [],
        modelSelection: { instanceId: supportedGemini, model: "gemini-4-neon" },
        runtimeMode: "full-access",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        createdAt: "2026-11-10T00:00:05.000Z",
      });
      yield* settleReactorUntil(
        readThreadFollowUpState(sql, supportedThread).pipe(
          Effect.map((state) => (state.items.length === 0 ? state : null)),
        ),
      );

      // 2. Unsupported or unconfirmed Gemini instance blocks with secrets-unavailable.
      for (const [label, instanceId] of [
        ["unsupported", unsupportedGemini],
        ["unconfirmed", unconfirmedGemini],
      ] as const) {
        const blockedThread = ThreadId.make(`reactor-gemini-secrets-${label}`);
        yield* seedProjectAndThread({ threadId: blockedThread, instanceId });
        const blockedSecret = yield* Effect.promise(() =>
          getThreadSecretsStore(config.secretsDir).prepare(
            blockedThread,
            `Use [sec:gemini-follow-up-${label}]`,
          ),
        );
        yield* engine.dispatch({
          type: "thread.follow-up.enqueue",
          commandId: CommandId.make(`cmd-gemini-sec-${label}`),
          threadId: blockedThread,
          itemId: FollowUpQueueItemId.make(`fu-gemini-sec-${label}`),
          promptText: blockedSecret.text,
          attachments: [],
          modelSelection: { instanceId, model: "gemini-4-neon" },
          runtimeMode: "full-access",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          createdAt: "2026-11-10T00:00:06.000Z",
        });
        const blockedState = yield* settleReactorUntil(
          snapshotQuery.getSnapshot().pipe(
            Effect.map((snap) => {
              const thread = snap.threads.find((entry) => entry.id === blockedThread);
              return thread?.queuedFollowUps?.[0]?.blockedCode ? thread : null;
            }),
          ),
        );
        assert.equal(blockedState.queuedFollowUps?.[0]?.blockedCode, "secrets-unavailable");
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(
        makeReactorTestLayer({
          instances: [
            makeFakeInstance({
              instanceId: ProviderInstanceId.make("gemini-supported"),
              enabled: true,
              driver: "gemini",
              cafeSecrets: true,
            }),
            makeFakeInstance({
              instanceId: ProviderInstanceId.make("gemini-unsupported"),
              enabled: true,
              driver: "gemini",
              cafeSecrets: false,
            }),
            makeFakeInstance({
              instanceId: ProviderInstanceId.make("gemini-unconfirmed"),
              enabled: true,
              driver: "gemini",
            }),
          ],
        }),
      ),
    ),
  );

  it.effect(
    "expires stale follow-up edit holds after 60 seconds and reports foreign holds accurately",
    () =>
      Effect.gen(function* () {
        const reactor = yield* FollowUpQueueReactor;
        const threadId = ThreadId.make("reactor-hold-ttl");
        const itemId = FollowUpQueueItemId.make("fu-hold-ttl-1");

        // Connection A acquires an edit hold on itemId.
        const hasForeignEditHold = reactor.hasForeignEditHold!;
        const hasActiveEditHold = reactor.hasActiveEditHold!;
        yield* reactor.setEditHold("conn-a", threadId, itemId);
        assert.equal(yield* hasForeignEditHold("conn-a", threadId, itemId), false);
        assert.equal(yield* hasForeignEditHold("conn-b", threadId, itemId), true);
        assert.equal(yield* hasActiveEditHold(threadId, itemId), true);

        // Renewing within 60s keeps the hold alive.
        yield* TestClock.adjust("40 seconds");
        assert.equal(yield* hasForeignEditHold("conn-b", threadId, itemId), true);
        assert.equal(yield* hasActiveEditHold(threadId, itemId), true);
        yield* reactor.setEditHold("conn-a", threadId, itemId);
        yield* TestClock.adjust("40 seconds");
        assert.equal(yield* hasForeignEditHold("conn-b", threadId, itemId), true);
        assert.equal(yield* hasActiveEditHold(threadId, itemId), true);

        // Failing to renew past 60s expires the hold automatically.
        yield* TestClock.adjust("61 seconds");
        assert.equal(yield* hasForeignEditHold("conn-b", threadId, itemId), false);
        assert.equal(yield* hasActiveEditHold(threadId, itemId), false);

        // Explicit release clears immediately.
        yield* reactor.setEditHold("conn-a", threadId, itemId);
        assert.equal(yield* hasForeignEditHold("conn-b", threadId, itemId), true);
        assert.equal(yield* hasActiveEditHold(threadId, itemId), true);
        yield* reactor.setEditHold("conn-a", threadId, null);
        assert.equal(yield* hasForeignEditHold("conn-b", threadId, itemId), false);
        assert.equal(yield* hasActiveEditHold(threadId, itemId), false);
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.merge(makeReactorTestLayer(), TestClock.layer())),
      ),
  );

  it.live("keeps queue paused and does not auto-dispatch when enqueue sets pauseQueue: true", () =>
    Effect.gen(function* () {
      const engine = yield* OrchestrationEngineService;
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const reactor = yield* FollowUpQueueReactor;
      yield* Scope.Scope;

      yield* reactor.start();
      const threadId = ThreadId.make("reactor-paused-enqueue");
      yield* seedProjectAndThread({ threadId });

      const pausedItemId = FollowUpQueueItemId.make("fu-paused-enqueue-1");
      yield* engine.dispatch({
        type: "thread.follow-up.enqueue",
        commandId: CommandId.make("cmd-enq-paused-only"),
        threadId,
        itemId: pausedItemId,
        promptText: "Draft moved to queue on revert",
        attachments: [],
        modelSelection: { instanceId: INSTANCE_ID, model: "gpt-5-codex" },
        runtimeMode: "full-access",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        pauseQueue: true,
        createdAt: "2026-11-10T00:00:01.000Z",
      });

      yield* Effect.yieldNow;
      yield* reactor.drain;

      const afterDrain = yield* snapshotQuery.getSnapshot();
      const thread = afterDrain.threads.find((entry) => entry.id === threadId);
      assert.equal(thread?.followUpQueuePaused, true);
      assert.deepEqual(
        thread?.queuedFollowUps?.map((item) => item.id),
        [pausedItemId],
      );
      assert.isFalse(
        thread?.messages.some((message) => message.id === MessageId.make(pausedItemId)),
      );
    }).pipe(Effect.scoped, Effect.provide(makeReactorTestLayer())),
  );

  it.effect(
    "keeps expired edit holds eligible for reaping across passive queries and evaluations of another thread",
    () =>
      Effect.gen(function* () {
        const engine = yield* OrchestrationEngineService;
        const sql = yield* SqlClient.SqlClient;
        const reactor = yield* FollowUpQueueReactor;

        const hasActiveEditHold = reactor.hasActiveEditHold;
        const hasForeignEditHold = reactor.hasForeignEditHold;
        if (!hasActiveEditHold || !hasForeignEditHold) {
          return assert.fail("Expected FollowUpQueueReactor edit-hold query methods");
        }

        yield* reactor.start();

        const threadA1 = ThreadId.make("reactor-expiry-a1");
        const threadA2 = ThreadId.make("reactor-expiry-a2");
        const threadA3 = ThreadId.make("reactor-expiry-a3");
        const threadA4 = ThreadId.make("reactor-expiry-a4");
        const threadB = ThreadId.make("reactor-expiry-b");
        const fuA1 = FollowUpQueueItemId.make("fu-expiry-a1");
        const fuA2 = FollowUpQueueItemId.make("fu-expiry-a2");
        const fuA3 = FollowUpQueueItemId.make("fu-expiry-a3");
        const fuA4 = FollowUpQueueItemId.make("fu-expiry-a4");
        const fuB = FollowUpQueueItemId.make("fu-expiry-b");

        const setupHeldThread = (input: {
          readonly threadId: ThreadId;
          readonly itemId: FollowUpQueueItemId;
          readonly turnId: TurnId;
          readonly suffix: string;
        }) =>
          Effect.gen(function* () {
            yield* seedProjectAndThread({ threadId: input.threadId });
            yield* startTurn({
              threadId: input.threadId,
              turnId: input.turnId,
              messageId: MessageId.make(`msg-init-${input.suffix}`),
              text: `Initial ${input.suffix}`,
              occurredAt: "2026-11-10T00:00:01.000Z",
              commandSuffix: input.suffix,
            });
            yield* engine.dispatch({
              type: "thread.follow-up.enqueue",
              commandId: CommandId.make(`cmd-enq-${input.suffix}`),
              threadId: input.threadId,
              itemId: input.itemId,
              promptText: `Queued ${input.suffix}`,
              attachments: [],
              modelSelection: { instanceId: INSTANCE_ID, model: "gpt-5-codex" },
              runtimeMode: "full-access",
              interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
              createdAt: "2026-11-10T00:00:02.000Z",
            });
          });

        yield* setupHeldThread({
          threadId: threadA1,
          itemId: fuA1,
          turnId: TurnId.make("turn-exp-a1"),
          suffix: "exp-a1",
        });
        yield* setupHeldThread({
          threadId: threadA2,
          itemId: fuA2,
          turnId: TurnId.make("turn-exp-a2"),
          suffix: "exp-a2",
        });
        yield* setupHeldThread({
          threadId: threadA3,
          itemId: fuA3,
          turnId: TurnId.make("turn-exp-a3"),
          suffix: "exp-a3",
        });
        yield* setupHeldThread({
          threadId: threadA4,
          itemId: fuA4,
          turnId: TurnId.make("turn-exp-a4"),
          suffix: "exp-a4",
        });
        yield* setupHeldThread({
          threadId: threadB,
          itemId: fuB,
          turnId: TurnId.make("turn-exp-b"),
          suffix: "exp-b",
        });

        const queuedIds = (threadId: ThreadId) =>
          readThreadFollowUpState(sql, threadId).pipe(
            Effect.map((state) => state.items.map((item) => item.id)),
          );

        // t = 5s: acquire A1 hold (expires at 65s).
        yield* TestClock.adjust("5 seconds");
        yield* reactor.setEditHold("conn-a1", threadA1, fuA1);
        yield* finishTurn({
          threadId: threadA1,
          turnId: TurnId.make("turn-exp-a1"),
          completedAt: "2026-11-10T00:00:05.000Z",
          commandSuffix: "exp-a1",
        });
        yield* Effect.yieldNow;
        yield* reactor.drain;
        assert.deepEqual(yield* queuedIds(threadA1), [fuA1]);

        // t = 20s: acquire A2 and B holds (expire at 80s).
        yield* TestClock.adjust("15 seconds");
        yield* reactor.setEditHold("conn-a2", threadA2, fuA2);
        yield* finishTurn({
          threadId: threadA2,
          turnId: TurnId.make("turn-exp-a2"),
          completedAt: "2026-11-10T00:00:20.000Z",
          commandSuffix: "exp-a2",
        });
        yield* reactor.setEditHold("conn-b", threadB, fuB);
        yield* finishTurn({
          threadId: threadB,
          turnId: TurnId.make("turn-exp-b"),
          completedAt: "2026-11-10T00:00:20.000Z",
          commandSuffix: "exp-b",
        });
        yield* Effect.yieldNow;
        yield* reactor.drain;
        assert.deepEqual(yield* queuedIds(threadA2), [fuA2]);
        assert.deepEqual(yield* queuedIds(threadB), [fuB]);

        // t = 35s: acquire A3 hold (expires at 95s).
        yield* TestClock.adjust("15 seconds");
        yield* reactor.setEditHold("conn-a3", threadA3, fuA3);
        yield* finishTurn({
          threadId: threadA3,
          turnId: TurnId.make("turn-exp-a3"),
          completedAt: "2026-11-10T00:00:35.000Z",
          commandSuffix: "exp-a3",
        });
        yield* Effect.yieldNow;
        yield* reactor.drain;
        assert.deepEqual(yield* queuedIds(threadA3), [fuA3]);

        // t = 50s: acquire A4 hold (expires at 110s) and renew B (expires at 110s).
        yield* TestClock.adjust("15 seconds");
        yield* reactor.setEditHold("conn-a4", threadA4, fuA4);
        yield* finishTurn({
          threadId: threadA4,
          turnId: TurnId.make("turn-exp-a4"),
          completedAt: "2026-11-10T00:00:50.000Z",
          commandSuffix: "exp-a4",
        });
        yield* reactor.setEditHold("conn-b", threadB, fuB);
        yield* Effect.yieldNow;
        yield* reactor.drain;
        assert.deepEqual(yield* queuedIds(threadA4), [fuA4]);

        // Phase 1 (t = 66s): A1 expired at 65s; querying B via hasActiveEditHold must not consume A1's wake.
        yield* TestClock.adjust("16 seconds");
        assert.equal(yield* hasActiveEditHold(threadB, fuB), true);
        yield* TestClock.adjust("9 seconds"); // t = 75s reaper tick
        yield* Effect.yieldNow;
        yield* reactor.drain;
        assert.deepEqual(yield* queuedIds(threadA1), []);
        assert.deepEqual(yield* queuedIds(threadA2), [fuA2]);
        assert.deepEqual(yield* queuedIds(threadB), [fuB]);

        // Phase 2 (t = 81s): A2 expired at 80s; querying B via hasForeignEditHold must not consume A2's wake.
        yield* TestClock.adjust("6 seconds");
        assert.equal(yield* hasForeignEditHold("conn-other", threadB, fuB), true);
        assert.equal(yield* hasForeignEditHold("conn-b", threadB, fuB), false);
        yield* TestClock.adjust("9 seconds"); // t = 90s reaper tick
        yield* Effect.yieldNow;
        yield* reactor.drain;
        assert.deepEqual(yield* queuedIds(threadA2), []);
        assert.deepEqual(yield* queuedIds(threadA3), [fuA3]);
        assert.deepEqual(yield* queuedIds(threadB), [fuB]);

        // Renew B at t = 90s (expires at 150s) so it stays active through phases 3 and 4.
        yield* reactor.setEditHold("conn-b", threadB, fuB);

        // Phase 3 (t = 96s): A3 expired at 95s; evaluating B must not consume A3's wake.
        yield* TestClock.adjust("6 seconds");
        yield* reactor.requestEvaluation(threadB);
        yield* Effect.yieldNow;
        yield* reactor.drain;
        assert.deepEqual(yield* queuedIds(threadB), [fuB]);
        yield* TestClock.adjust("9 seconds"); // t = 105s reaper tick
        yield* Effect.yieldNow;
        yield* reactor.drain;
        assert.deepEqual(yield* queuedIds(threadA3), []);
        assert.deepEqual(yield* queuedIds(threadA4), [fuA4]);
        assert.deepEqual(yield* queuedIds(threadB), [fuB]);

        // Phase 4 (t = 111s): A4 expired at 110s; passive queries on A4 report expiry without consuming A4's wake.
        yield* TestClock.adjust("6 seconds");
        assert.equal(yield* hasActiveEditHold(threadA4, fuA4), false);
        assert.equal(yield* hasForeignEditHold("conn-other", threadA4, fuA4), false);
        yield* TestClock.adjust("9 seconds"); // t = 120s reaper tick
        yield* Effect.yieldNow;
        yield* reactor.drain;
        assert.deepEqual(yield* queuedIds(threadA4), []);
        assert.deepEqual(yield* queuedIds(threadB), [fuB]);

        // Phase 5 (t = 150s -> 165s): B expires at 150s and drains once; extra reap tick sends nothing twice.
        yield* TestClock.adjust("30 seconds"); // t = 150s reaper tick
        yield* Effect.yieldNow;
        yield* reactor.drain;
        assert.deepEqual(yield* queuedIds(threadB), []);

        yield* TestClock.adjust("15 seconds"); // t = 165s extra reaper tick
        yield* Effect.yieldNow;
        yield* reactor.drain;

        const events = yield* engine.readEvents(0).pipe(Stream.runCollect);
        const dispatchedFor = (threadId: ThreadId, expectedItemId: FollowUpQueueItemId) =>
          events.flatMap((event) =>
            event.type === "thread.turn-start-requested" &&
            event.payload.threadId === threadId &&
            event.payload.messageId === MessageId.make(expectedItemId)
              ? [event.payload.messageId]
              : [],
          );

        assert.deepEqual(dispatchedFor(threadA1, fuA1), [MessageId.make(fuA1)]);
        assert.deepEqual(dispatchedFor(threadA2, fuA2), [MessageId.make(fuA2)]);
        assert.deepEqual(dispatchedFor(threadA3, fuA3), [MessageId.make(fuA3)]);
        assert.deepEqual(dispatchedFor(threadA4, fuA4), [MessageId.make(fuA4)]);
        assert.deepEqual(dispatchedFor(threadB, fuB), [MessageId.make(fuB)]);
      }).pipe(Effect.scoped, Effect.provide(makeReactorTestLayer())),
  );

  it.effect(
    "preserves expiry wakes across renewals, multi-holder leases, post-expiry hold switches, and pre-reap evaluations without duplicate sends",
    () =>
      Effect.gen(function* () {
        const engine = yield* OrchestrationEngineService;
        const sql = yield* SqlClient.SqlClient;
        const reactor = yield* FollowUpQueueReactor;

        const hasActiveEditHold = reactor.hasActiveEditHold;
        const hasForeignEditHold = reactor.hasForeignEditHold;
        if (!hasActiveEditHold || !hasForeignEditHold) {
          return assert.fail("Expected FollowUpQueueReactor edit-hold query methods");
        }

        yield* reactor.start();

        const threadA = ThreadId.make("reactor-renew-a");
        const threadB = ThreadId.make("reactor-renew-b");
        const threadC = ThreadId.make("reactor-renew-c");
        const threadD = ThreadId.make("reactor-renew-d");
        const threadE = ThreadId.make("reactor-renew-e");
        const fuA = FollowUpQueueItemId.make("fu-renew-a");
        const fuB = FollowUpQueueItemId.make("fu-renew-b");
        const fuC = FollowUpQueueItemId.make("fu-renew-c");
        const fuD1 = FollowUpQueueItemId.make("fu-renew-d1");
        const fuD2 = FollowUpQueueItemId.make("fu-renew-d2");
        const fuE = FollowUpQueueItemId.make("fu-renew-e");

        const seedRunningWithItems = (input: {
          readonly threadId: ThreadId;
          readonly turnId: TurnId;
          readonly items: ReadonlyArray<FollowUpQueueItemId>;
          readonly suffix: string;
        }) =>
          Effect.gen(function* () {
            yield* seedProjectAndThread({ threadId: input.threadId });
            yield* startTurn({
              threadId: input.threadId,
              turnId: input.turnId,
              messageId: MessageId.make(`msg-renew-init-${input.suffix}`),
              text: `Initial ${input.suffix}`,
              occurredAt: "2026-11-10T00:00:01.000Z",
              commandSuffix: `renew-${input.suffix}`,
            });
            for (const [index, itemId] of input.items.entries()) {
              yield* engine.dispatch({
                type: "thread.follow-up.enqueue",
                commandId: CommandId.make(`cmd-renew-enq-${input.suffix}-${index}`),
                threadId: input.threadId,
                itemId,
                promptText: `Queued ${itemId}`,
                attachments: [],
                modelSelection: { instanceId: INSTANCE_ID, model: "gpt-5-codex" },
                runtimeMode: "full-access",
                interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
                createdAt: `2026-11-10T00:00:0${index + 2}.000Z`,
              });
            }
          });

        yield* seedRunningWithItems({
          threadId: threadA,
          turnId: TurnId.make("turn-renew-a"),
          items: [fuA],
          suffix: "a",
        });
        yield* seedRunningWithItems({
          threadId: threadB,
          turnId: TurnId.make("turn-renew-b"),
          items: [fuB],
          suffix: "b",
        });
        yield* seedRunningWithItems({
          threadId: threadC,
          turnId: TurnId.make("turn-renew-c"),
          items: [fuC],
          suffix: "c",
        });
        yield* seedRunningWithItems({
          threadId: threadD,
          turnId: TurnId.make("turn-renew-d"),
          items: [fuD1, fuD2],
          suffix: "d",
        });
        yield* seedRunningWithItems({
          threadId: threadE,
          turnId: TurnId.make("turn-renew-e"),
          items: [fuE],
          suffix: "e",
        });

        const queuedIds = (threadId: ThreadId) =>
          readThreadFollowUpState(sql, threadId).pipe(
            Effect.map((state) => state.items.map((item) => item.id)),
          );

        // 1. Renewing A and B extends their holds; renewing only B after A expires still lets A drain.
        yield* TestClock.adjust("5 seconds"); // t = 5s
        yield* reactor.setEditHold("conn-a", threadA, fuA);
        yield* reactor.setEditHold("conn-a", threadB, fuB);
        yield* finishTurn({
          threadId: threadA,
          turnId: TurnId.make("turn-renew-a"),
          completedAt: "2026-11-10T00:00:05.000Z",
          commandSuffix: "renew-a",
        });
        yield* finishTurn({
          threadId: threadB,
          turnId: TurnId.make("turn-renew-b"),
          completedAt: "2026-11-10T00:00:05.000Z",
          commandSuffix: "renew-b",
        });
        yield* Effect.yieldNow;
        yield* reactor.drain;

        yield* TestClock.adjust("35 seconds"); // t = 40s: renew both -> expire at 100s
        yield* reactor.setEditHold("conn-a", threadA, fuA);
        yield* reactor.setEditHold("conn-a", threadB, fuB);

        yield* TestClock.adjust("35 seconds"); // t = 75s: past original 65s expiry; both stay held
        yield* Effect.yieldNow;
        yield* reactor.drain;
        assert.deepEqual(yield* queuedIds(threadA), [fuA]);
        assert.deepEqual(yield* queuedIds(threadB), [fuB]);
        assert.equal(yield* hasActiveEditHold(threadA, fuA), true);
        assert.equal(yield* hasForeignEditHold("conn-other", threadA, fuA), true);
        assert.equal(yield* hasForeignEditHold("conn-a", threadA, fuA), false);

        yield* TestClock.adjust("5 seconds"); // t = 80s: renew only B -> expires at 140s
        yield* reactor.setEditHold("conn-a", threadB, fuB);

        yield* TestClock.adjust("21 seconds"); // t = 101s: A expired at 100s; renew B again (-> 161s) and query
        yield* reactor.setEditHold("conn-a", threadB, fuB);
        assert.equal(yield* hasActiveEditHold(threadB, fuB), true);
        assert.equal(yield* hasActiveEditHold(threadA, fuA), false);

        yield* TestClock.adjust("4 seconds"); // t = 105s reaper tick: A drains, B stays held
        yield* Effect.yieldNow;
        yield* reactor.drain;
        assert.deepEqual(yield* queuedIds(threadA), []);
        assert.deepEqual(yield* queuedIds(threadB), [fuB]);

        // 2. Multi-holder lease on C: conn-1 expires while conn-2 renews, then conn-2 expires.
        yield* TestClock.adjust("5 seconds"); // t = 110s: conn-1 expires at 170s
        yield* reactor.setEditHold("conn-1", threadC, fuC);
        yield* finishTurn({
          threadId: threadC,
          turnId: TurnId.make("turn-renew-c"),
          completedAt: "2026-11-10T00:01:50.000Z",
          commandSuffix: "renew-c",
        });
        yield* Effect.yieldNow;
        yield* reactor.drain;

        yield* TestClock.adjust("15 seconds"); // t = 125s: conn-2 expires at 185s
        yield* reactor.setEditHold("conn-2", threadC, fuC);
        yield* TestClock.adjust("30 seconds"); // t = 155s: conn-2 renews -> expires at 215s
        yield* reactor.setEditHold("conn-2", threadC, fuC);

        yield* TestClock.adjust("16 seconds"); // t = 171s: B drained at 165s; C's conn-1 expired, conn-2 active
        yield* Effect.yieldNow;
        yield* reactor.drain;
        assert.deepEqual(yield* queuedIds(threadB), []);
        assert.equal(yield* hasActiveEditHold(threadC, fuC), true);
        assert.equal(yield* hasForeignEditHold("conn-2", threadC, fuC), false);
        assert.equal(yield* hasForeignEditHold("conn-1", threadC, fuC), true);

        yield* TestClock.adjust("9 seconds"); // t = 180s reaper tick: conn-1 reaped, conn-2 still holds C
        yield* Effect.yieldNow;
        yield* reactor.drain;
        assert.deepEqual(yield* queuedIds(threadC), [fuC]);

        yield* TestClock.adjust("36 seconds"); // t = 216s: conn-2 expired at 215s; passive queries must not strand C
        assert.equal(yield* hasActiveEditHold(threadB, fuB), false);
        assert.equal(yield* hasForeignEditHold("conn-1", threadC, fuC), false);

        yield* TestClock.adjust("9 seconds"); // t = 225s reaper tick: C drains
        yield* Effect.yieldNow;
        yield* reactor.drain;
        assert.deepEqual(yield* queuedIds(threadC), []);

        // 3. Post-expiry hold switch on D after querying B still wakes D; pre-reap evaluation on E avoids duplicate sends.
        yield* TestClock.adjust("5 seconds"); // t = 230s: D and E expire at 290s
        yield* reactor.setEditHold("conn-d", threadD, fuD1);
        yield* finishTurn({
          threadId: threadD,
          turnId: TurnId.make("turn-renew-d"),
          completedAt: "2026-11-10T00:03:50.000Z",
          commandSuffix: "renew-d",
        });
        yield* reactor.setEditHold("conn-e", threadE, fuE);
        yield* finishTurn({
          threadId: threadE,
          turnId: TurnId.make("turn-renew-e"),
          completedAt: "2026-11-10T00:03:50.000Z",
          commandSuffix: "renew-e",
        });
        yield* Effect.yieldNow;
        yield* reactor.drain;
        assert.deepEqual(yield* queuedIds(threadD), [fuD1, fuD2]);
        assert.deepEqual(yield* queuedIds(threadE), [fuE]);

        yield* TestClock.adjust("61 seconds"); // t = 291s: D and E expired at 290s
        assert.equal(yield* hasActiveEditHold(threadB, fuB), false);
        assert.equal(yield* hasForeignEditHold("conn-other", threadB, fuB), false);

        // Switching from expired fuD1 to fuD2 must still wake threadD to dispatch fuD1 while holding fuD2.
        yield* reactor.setEditHold("conn-d", threadD, fuD2);
        yield* Effect.yieldNow;
        yield* reactor.drain;
        assert.deepEqual(yield* queuedIds(threadD), [fuD2]);

        // Direct evaluation on E after expiry dispatches fuE; the subsequent reaper tick must not duplicate it.
        yield* reactor.requestEvaluation(threadE);
        yield* Effect.yieldNow;
        yield* reactor.drain;
        assert.deepEqual(yield* queuedIds(threadE), []);

        yield* TestClock.adjust("9 seconds"); // t = 300s reaper tick
        yield* Effect.yieldNow;
        yield* reactor.drain;
        assert.deepEqual(yield* queuedIds(threadD), [fuD2]);

        const events = yield* engine.readEvents(0).pipe(Stream.runCollect);
        const followUpDispatchesFor = (
          threadId: ThreadId,
          candidateIds: ReadonlyArray<FollowUpQueueItemId>,
        ) => {
          const expected = new Set(candidateIds.map((id) => MessageId.make(id)));
          return events.flatMap((event) =>
            event.type === "thread.turn-start-requested" &&
            event.payload.threadId === threadId &&
            expected.has(event.payload.messageId)
              ? [event.payload.messageId]
              : [],
          );
        };

        assert.deepEqual(followUpDispatchesFor(threadA, [fuA]), [MessageId.make(fuA)]);
        assert.deepEqual(followUpDispatchesFor(threadB, [fuB]), [MessageId.make(fuB)]);
        assert.deepEqual(followUpDispatchesFor(threadC, [fuC]), [MessageId.make(fuC)]);
        assert.deepEqual(followUpDispatchesFor(threadD, [fuD1, fuD2]), [MessageId.make(fuD1)]);
        assert.deepEqual(followUpDispatchesFor(threadE, [fuE]), [MessageId.make(fuE)]);
      }).pipe(Effect.scoped, Effect.provide(makeReactorTestLayer())),
  );
});
