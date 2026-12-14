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
  readonly driver?: "codex" | "claudeAgent";
}): ProviderInstance {
  return {
    instanceId: options.instanceId,
    driverKind: ProviderDriverKind.make(options.driver ?? "codex"),
    enabled: options.enabled,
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
});
