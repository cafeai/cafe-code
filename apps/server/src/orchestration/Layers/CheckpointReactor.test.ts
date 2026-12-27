import type { OrchestrationEvent } from "@cafecode/contracts";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
// @effect-diagnostics nodeBuiltinImport:off
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  CheckpointRef,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EventId,
  FollowUpQueueItemId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderRuntimeEvent,
  ProviderSession,
  ThreadId,
  TurnId,
} from "@cafecode/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { afterEach, describe, expect, it, onTestFailed, vi, type TestContext } from "vitest";

import { ServerConfig } from "../../config.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../../persistence/Layers/OrchestrationEventStore.ts";
import { SqlitePersistenceTest } from "../../persistence/Sqlite.test.fixture.ts";
import { isThreadBusyForFollowUpDispatch } from "../../persistence/threadFollowUpQueue.ts";
import { RepositoryIdentityResolver } from "../../project/Services/RepositoryIdentityResolver.ts";
import { registerPrivateFixture } from "../../provider/astreaPrivacy.testSupport.ts";
import {
  ProviderAdapterRequestError,
  ProviderAdapterRewindOutcomeUnknownError,
} from "../../provider/Errors.ts";
import {
  ProviderService,
  type ProviderServiceShape,
} from "../../provider/Services/ProviderService.ts";
import { OrchestrationCommandInvariantError } from "../Errors.ts";
import { CheckpointReactor } from "../Services/CheckpointReactor.ts";
import {
  OrchestrationEngineService,
  type OrchestrationEngineShape,
} from "../Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import { ProviderRuntimeIngestionService } from "../Services/ProviderRuntimeIngestion.ts";
import { RuntimeReceiptBus } from "../Services/RuntimeReceiptBus.ts";
import { CheckpointReactorLive, turnBoundaryCheckpointRef } from "./CheckpointReactor.ts";
import { OrchestrationEngineLive } from "./OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "./ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./ProjectionSnapshotQuery.ts";
import { RuntimeReceiptBusLive } from "./RuntimeReceiptBus.ts";

const encodeJsonString = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const RepositoryIdentityResolverTest = Layer.succeed(RepositoryIdentityResolver, {
  resolve: () => Effect.succeed(null),
});

const asProjectId = (value: string): ProjectId => ProjectId.make(value);
const asTurnId = (value: string): TurnId => TurnId.make(value);

type LegacyProviderRuntimeEvent = {
  readonly type: string;
  readonly eventId: EventId;
  readonly provider: ProviderDriverKind;
  readonly createdAt: string;
  readonly threadId: ThreadId;
  readonly turnId?: string | undefined;
  readonly itemId?: string | undefined;
  readonly requestId?: string | undefined;
  readonly providerInstanceId?: ProviderInstanceId | undefined;
  readonly subagentRuntimeId?: string | undefined;
  readonly payload?: unknown | undefined;
  readonly [key: string]: unknown;
};

function createProviderServiceHarness(
  cwd: string,
  hasSession = true,
  providerName: ProviderSession["provider"] = ProviderDriverKind.make("codex"),
  resumeCursor?: unknown,
) {
  const now = "2026-01-01T00:00:00.000Z";
  const runtimeEventPubSub = Effect.runSync(PubSub.unbounded<ProviderRuntimeEvent>());
  let currentSessions: ReadonlyArray<ProviderSession> = hasSession
    ? [
        {
          provider: providerName,
          status: "ready",
          runtimeMode: "full-access",
          threadId: ThreadId.make("thread-1"),
          cwd,
          ...(resumeCursor !== undefined ? { resumeCursor } : {}),
          createdAt: now,
          updatedAt: now,
        },
      ]
    : [];

  const rollbackConversation = vi.fn(
    (_input: {
      readonly threadId: ThreadId;
      readonly numTurns: number;
    }): ReturnType<ProviderServiceShape["rollbackConversation"]> => Effect.void,
  );
  const prepareConversationRollback = vi.fn<
    NonNullable<ProviderServiceShape["prepareConversationRollback"]>
  >(() => Effect.void);
  const commitConversationRollback = vi.fn<
    NonNullable<ProviderServiceShape["commitConversationRollback"]>
  >(() => Effect.void);
  const finishConversationRollback = vi.fn<
    NonNullable<ProviderServiceShape["finishConversationRollback"]>
  >(() => Effect.void);

  const unsupported = <A>() =>
    Effect.die(new Error("Unsupported provider call in test")) as Effect.Effect<A, never>;
  const listSessions = () => Effect.sync(() => currentSessions);
  const service: ProviderServiceShape = {
    startSession: () => unsupported(),
    forkSession: () => unsupported(),
    discardSessionFork: () => unsupported(),
    sendTurn: () => unsupported(),
    steerTurn: () => unsupported(),
    interruptTurn: () => unsupported(),
    respondToRequest: () => unsupported(),
    respondToUserInput: () => unsupported(),
    snoozeUserInput: () => unsupported(),
    stopSession: () => unsupported(),
    quiesceThreadForHardDelete: () => unsupported(),
    restartProviderRuntime: () => unsupported(),
    listSessions,
    getCapabilities: () =>
      Effect.succeed({ sessionModelSwitch: "in-session", liveSteer: "unsupported" }),
    getInstanceInfo: (instanceId) =>
      Effect.succeed({
        instanceId,
        driverKind: ProviderDriverKind.make(providerName),
        displayName: undefined,
        enabled: true,
        continuationIdentity: {
          driverKind: ProviderDriverKind.make(providerName),
          continuationKey: `${providerName}:instance:${instanceId}`,
        },
      }),
    rollbackConversation,
    prepareConversationRollback,
    commitConversationRollback,
    finishConversationRollback,
    readSubagentDetail: () => unsupported(),
    get streamEvents() {
      return Stream.fromPubSub(runtimeEventPubSub);
    },
  };

  const emit = (event: LegacyProviderRuntimeEvent): void => {
    Effect.runSync(PubSub.publish(runtimeEventPubSub, event as unknown as ProviderRuntimeEvent));
  };

  const setSessions = (next: ReadonlyArray<ProviderSession>): void => {
    currentSessions = next;
  };

  return {
    service,
    rollbackConversation,
    prepareConversationRollback,
    commitConversationRollback,
    finishConversationRollback,
    emit,
    setSessions,
  };
}

async function waitForThread(
  readModel: () => Promise<{
    readonly threads: ReadonlyArray<{
      readonly id: ThreadId;
      readonly latestTurn: { readonly turnId: string } | null;
      readonly checkpoints: ReadonlyArray<{
        readonly turnId: TurnId;
        readonly checkpointTurnCount: number;
        readonly checkpointRef: CheckpointRef;
        readonly status: string;
        readonly files: ReadonlyArray<unknown>;
      }>;
      readonly activities: ReadonlyArray<{ readonly kind: string; readonly payload?: unknown }>;
    }>;
  }>,
  predicate: (thread: {
    latestTurn: { turnId: string } | null;
    checkpoints: ReadonlyArray<{
      readonly turnId: TurnId;
      readonly checkpointTurnCount: number;
      readonly checkpointRef: CheckpointRef;
      readonly status: string;
      readonly files: ReadonlyArray<unknown>;
    }>;
    activities: ReadonlyArray<{ readonly kind: string; readonly payload?: unknown }>;
  }) => boolean,
  timeoutMs = 15_000,
) {
  const deadline = (await Effect.runPromise(Clock.currentTimeMillis)) + timeoutMs;
  const poll = async (): Promise<{
    latestTurn: { turnId: string } | null;
    checkpoints: ReadonlyArray<{
      readonly turnId: TurnId;
      readonly checkpointTurnCount: number;
      readonly checkpointRef: CheckpointRef;
      readonly status: string;
      readonly files: ReadonlyArray<unknown>;
    }>;
    activities: ReadonlyArray<{ readonly kind: string; readonly payload?: unknown }>;
  }> => {
    const snapshot = await readModel();
    const thread = snapshot.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    if (thread && predicate(thread)) {
      return thread;
    }
    if ((await Effect.runPromise(Clock.currentTimeMillis)) >= deadline) {
      throw new Error("Timed out waiting for thread state.");
    }
    await Effect.runPromise(Effect.sleep("10 millis"));
    return poll();
  };
  return poll();
}

const checkpointEvents = new WeakMap<
  OrchestrationEngineShape,
  Effect.Effect<OrchestrationEvent, Cause.Done>
>();
async function waitForEvent(
  engine: OrchestrationEngineShape,
  predicate: (event: OrchestrationEvent) => boolean,
  timeoutMs = 15_000,
) {
  const next = checkpointEvents.get(engine);
  if (!next) throw new Error("Fixture event subscription was not installed before dispatch");
  return Effect.runPromise(
    Effect.gen(function* () {
      while (true) {
        const event = yield* next;
        if (predicate(event)) return [event];
      }
    }).pipe(Effect.timeout(timeoutMs)),
  );
}

type ControlledRewindPhase =
  | "owner-start"
  | "runtime-start"
  | "engine-start"
  | "engine-returned"
  | "snapshot-service-start"
  | "snapshot-service-returned"
  | "reactor-service-start"
  | "reactor-service-returned"
  | "sql-service-start"
  | "sql-service-returned"
  | "receipt-service-start"
  | "receipt-service-returned"
  | "scope-start"
  | "scope-returned"
  | "subscription-start"
  | "subscription-returned"
  | "reactor-start"
  | "reactor-returned"
  | "project-dispatch-start"
  | "project-dispatch-returned"
  | "thread-dispatch-start"
  | "thread-dispatch-returned"
  | "session-dispatch-start"
  | "session-dispatch-returned"
  | "diff-dispatch-start"
  | "diff-dispatch-returned"
  | "seed-drain-returned"
  | "rewind-harness-returned"
  | "request-start"
  | "request-returned"
  | "prepare-observed"
  | "drain-observed"
  | "timer-registered"
  | "timer-observed"
  | "held-gate-release"
  | "worker-drain-start"
  | "final-drain-returned"
  | "snapshot-read-start"
  | "snapshot-read-returned"
  | "assertions-returned"
  | "retired";

interface RewindFixtureLifetime {
  readonly assertActive: () => void;
  readonly acquire: <A>(start: () => Promise<A>) => Promise<A>;
  readonly cleanup: () => Promise<void>;
  readonly record: (phase: ControlledRewindPhase) => void;
  readonly isRetired: () => boolean;
  readonly observe: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;
}

describe("CheckpointReactor", () => {
  let runtime: ManagedRuntime.ManagedRuntime<
    | OrchestrationEngineService
    | CheckpointReactor
    | ProjectionSnapshotQuery
    | RuntimeReceiptBus
    | SqlClient.SqlClient,
    unknown
  > | null = null;
  let scope: Scope.Closeable | null = null;
  const tempDirs: string[] = [];
  let controlledRewindCleanup: (() => Promise<void>) | undefined;

  function ownControlledRewind(
    context: TestContext,
    releaseHeld: () => void,
    fixture: "lifetime" | "drain-order" | "drain-timeout" = "lifetime",
  ): RewindFixtureLifetime {
    const observationStart = performance.now();
    const observations: {
      readonly phase: ControlledRewindPhase;
      readonly count: number;
      readonly elapsedMs: number;
    }[] = [];
    const counts = new Map<ControlledRewindPhase, number>();
    let recording = true;
    const record = (phase: ControlledRewindPhase) => {
      if (!recording || observations.length >= 96) return;
      const count = (counts.get(phase) ?? 0) + 1;
      counts.set(phase, count);
      const elapsed = performance.now() - observationStart;
      const elapsedMs = Number.isFinite(elapsed)
        ? Math.max(0, Math.min(86_400_000, Math.round(elapsed)))
        : 0;
      observations.push({ phase, count, elapsedMs });
    };
    onTestFailed(() => {
      Effect.runSync(
        Effect.logError("Synthetic controlled rewind passive observations", {
          fixture,
          observations,
        }),
      );
    });
    record("owner-start");
    let retired = false;
    let cleanupPromise: Promise<void> | undefined;
    const observerAbort = new AbortController();
    const pending = new Set<Promise<unknown>>();
    const assertActive = () => {
      if (retired || context.signal.aborted) throw new Error("Controlled rewind fixture retired.");
    };
    const acquire = async <A>(start: () => Promise<A>): Promise<A> => {
      assertActive();
      const operation = start().then((value) => {
        assertActive();
        return value;
      });
      pending.add(operation);
      void operation.then(
        () => pending.delete(operation),
        () => pending.delete(operation),
      );
      return await operation;
    };
    const retire = () => {
      if (!retired) {
        record("retired");
        recording = false;
      }
      retired = true;
      observerAbort.abort();
      releaseHeld();
    };
    const cleanup = (): Promise<void> => {
      if (cleanupPromise) return cleanupPromise;
      retire();
      cleanupPromise = (async () => {
        try {
          while (pending.size) await Promise.allSettled([...pending]);
        } finally {
          context.signal.removeEventListener("abort", retire);
        }
      })();
      return cleanupPromise;
    };
    controlledRewindCleanup = cleanup;
    context.signal.addEventListener("abort", retire, { once: true });
    context.onTestFinished(cleanup);
    if (context.signal.aborted) retire();
    return {
      assertActive,
      acquire,
      cleanup,
      record,
      isRetired: () => retired,
      observe: (effect) =>
        acquire(() => Effect.runPromise(effect, { signal: observerAbort.signal })),
    };
  }

  afterEach(async () => {
    const controlledCleanup = controlledRewindCleanup;
    controlledRewindCleanup = undefined;
    await controlledCleanup?.();
    if (scope) {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
    scope = null;
    if (runtime) {
      await runtime.dispose();
    }
    runtime = null;
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  async function createHarness(options?: {
    readonly hasSession?: boolean;
    readonly standalone?: boolean;
    readonly providerName?: ProviderDriverKind;
    readonly resumeCursor?: unknown;
    readonly autoPublishIngestionReceipt?: boolean;
    readonly runtimeReceiptBusLayer?: Layer.Layer<RuntimeReceiptBus>;
    readonly ingestionDrain?: Effect.Effect<void>;
    readonly testClock?: Clock.Clock;
    readonly rewindLifetime?: RewindFixtureLifetime;
  }) {
    const active = options?.rewindLifetime?.assertActive ?? (() => {});
    const phase = options?.rewindLifetime?.record ?? (() => {});
    active();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "cafe-code-checkpoint-reactor-"));
    tempDirs.push(cwd);
    const providerName = options?.providerName ?? ProviderDriverKind.make("codex");
    const provider = createProviderServiceHarness(
      cwd,
      options?.hasSession ?? true,
      providerName,
      options?.resumeCursor,
    );
    const orchestrationLayer = OrchestrationEngineLive.pipe(
      Layer.provide(OrchestrationProjectionSnapshotQueryLive),
      Layer.provide(OrchestrationProjectionPipelineLive),
      Layer.provide(OrchestrationEventStoreLive),
      Layer.provide(OrchestrationCommandReceiptRepositoryLive),
      Layer.provide(RepositoryIdentityResolverTest),
      Layer.provide(SqlitePersistenceTest),
    );
    const projectionSnapshotLayer = OrchestrationProjectionSnapshotQueryLive.pipe(
      Layer.provide(RepositoryIdentityResolverTest),
      Layer.provide(SqlitePersistenceTest),
    );

    const ServerConfigLayer = ServerConfig.layerTest(process.cwd(), {
      prefix: "cafe-code-checkpoint-reactor-test-",
    });
    const layer = CheckpointReactorLive.pipe(
      Layer.provideMerge(orchestrationLayer),
      Layer.provideMerge(projectionSnapshotLayer),
      Layer.provideMerge(options?.runtimeReceiptBusLayer ?? RuntimeReceiptBusLive),
      Layer.provideMerge(Layer.succeed(ProviderService, provider.service)),
      Layer.provide(
        Layer.succeed(ProviderRuntimeIngestionService, {
          start: () => Effect.void,
          drain: options?.ingestionDrain ?? Effect.void,
          retireThreadForHardDelete: () => Effect.void,
          completeThreadHardDelete: () => Effect.void,
        }),
      ),
      Layer.provideMerge(ServerConfigLayer),
      Layer.provideMerge(NodeServices.layer),
      Layer.provideMerge(SqlitePersistenceTest),
    );

    phase("runtime-start");
    runtime = ManagedRuntime.make(
      options?.testClock
        ? layer.pipe(Layer.provideMerge(Layer.succeed(Clock.Clock, options.testClock)))
        : layer,
    );
    phase("engine-start");
    const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
    phase("engine-returned");
    active();
    phase("snapshot-service-start");
    const snapshotQuery = await runtime.runPromise(Effect.service(ProjectionSnapshotQuery));
    phase("snapshot-service-returned");
    active();
    phase("reactor-service-start");
    const reactor = await runtime.runPromise(Effect.service(CheckpointReactor));
    phase("reactor-service-returned");
    active();
    phase("sql-service-start");
    const sql = await runtime.runPromise(Effect.service(SqlClient.SqlClient));
    phase("sql-service-returned");
    active();
    phase("receipt-service-start");
    const receiptBus = await runtime.runPromise(Effect.service(RuntimeReceiptBus));
    phase("receipt-service-returned");
    active();
    phase("scope-start");
    scope = await Effect.runPromise(Scope.make("sequential"));
    phase("scope-returned");
    active();
    // An AstreaAI chat needs a private content owner before thread.create.
    // Keep it alive through the reactor's refusal and the final snapshot so
    // the test exercises rollback policy with the normal privacy gates intact.
    if (providerName === "axiom") {
      await Effect.runPromise(registerPrivateFixture(sql).pipe(Scope.provide(scope)));
      active();
    }
    phase("subscription-start");
    const events = await Effect.runPromise(
      Stream.toQueue(engine.streamDomainEvents, { capacity: "unbounded" }).pipe(
        Scope.provide(scope),
      ),
    );
    active();
    phase("subscription-returned");
    checkpointEvents.set(engine, Queue.take(events));
    phase("reactor-start");
    await Effect.runPromise(reactor.start().pipe(Scope.provide(scope)));
    phase("reactor-returned");
    active();
    const drain = () => {
      active();
      phase("worker-drain-start");
      return options?.rewindLifetime
        ? options.rewindLifetime.observe(reactor.drain)
        : Effect.runPromise(reactor.drain);
    };
    const publishIngestionReceipt = (event: LegacyProviderRuntimeEvent) => {
      if (event.type !== "turn.completed" || !event.turnId) {
        return Promise.resolve();
      }
      return runtime!.runPromise(
        receiptBus.publish({
          type: "provider.turn.ingestion-quiesced",
          threadId: event.threadId,
          turnId: TurnId.make(String(event.turnId)),
          provider: event.provider,
          ...(event.providerInstanceId ? { providerInstanceId: event.providerInstanceId } : {}),
          sourceEventId: event.eventId,
          createdAt: event.createdAt,
        }),
      );
    };
    const emit = (event: LegacyProviderRuntimeEvent): void => {
      provider.emit(event);
      if (options?.autoPublishIngestionReceipt !== false) {
        void publishIngestionReceipt(event);
      }
    };

    const createdAt = "2026-01-01T00:00:00.000Z";
    active();
    if (!options?.standalone) {
      phase("project-dispatch-start");
      await Effect.runPromise(
        engine.dispatch({
          type: "project.create",
          commandId: CommandId.make("cmd-project-create"),
          projectId: asProjectId("project-1"),
          title: "Test Project",
          workspaceRoot: cwd,
          defaultModelSelection: {
            instanceId: ProviderInstanceId.make(providerName),
            model: "gpt-5-codex",
          },
          createdAt,
        }),
      );
      active();
      phase("project-dispatch-returned");
    }
    phase("thread-dispatch-start");
    await Effect.runPromise(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-create"),
        threadId: ThreadId.make("thread-1"),
        projectId: options?.standalone ? null : asProjectId("project-1"),
        title: "Thread",
        modelSelection: {
          instanceId: ProviderInstanceId.make(providerName),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );
    active();
    phase("thread-dispatch-returned");
    await drain();

    return {
      engine,
      readModel: () => Effect.runPromise(snapshotQuery.getSnapshot()),
      provider: {
        ...provider,
        emit,
      },
      publishIngestionReceipt,
      cwd,
      drain,
      snapshotQuery,
      sql,
    };
  }

  async function createRewindHarness(
    providerName: ProviderDriverKind = ProviderDriverKind.make("claudeAgent"),
    turnCounts: ReadonlyArray<number> = [1, 2],
    ingestionDrain?: Effect.Effect<void>,
    options?: {
      readonly testClock?: Clock.Clock;
      readonly rewindLifetime?: RewindFixtureLifetime;
      readonly standalone?: boolean;
      readonly hasSession?: boolean;
    },
  ) {
    const harness = await createHarness({
      providerName,
      ...(ingestionDrain ? { ingestionDrain } : {}),
      ...options,
    });
    const active = options?.rewindLifetime?.assertActive ?? (() => {});
    const phase = options?.rewindLifetime?.record ?? (() => {});
    active();
    const threadId = ThreadId.make("thread-1");
    const createdAt = "2026-01-01T00:00:00.000Z";
    phase("session-dispatch-start");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("rewind-session"),
        threadId,
        session: {
          threadId,
          status: options?.hasSession === false ? "stopped" : "ready",
          providerName,
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: createdAt,
        },
        createdAt,
      }),
    );
    phase("session-dispatch-returned");
    active();
    for (const turnCount of turnCounts) {
      active();
      phase("diff-dispatch-start");
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.diff.complete",
          commandId: CommandId.make(`rewind-diff-${turnCount}`),
          threadId,
          turnId: asTurnId(`native-turn-${turnCount}`),
          checkpointTurnCount: turnCount,
          checkpointRef: turnBoundaryCheckpointRef(threadId, turnCount),
          status: "ready",
          files: [],
          createdAt,
          completedAt: createdAt,
        }),
      );
      phase("diff-dispatch-returned");
    }
    active();
    await harness.drain();
    phase("seed-drain-returned");
    active();
    const request = (turnCount = 1) =>
      Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.checkpoint.revert",
          commandId: CommandId.make(`rewind-request-${crypto.randomUUID()}`),
          threadId,
          turnCount,
          createdAt,
        }),
      );
    phase("rewind-harness-returned");
    return {
      ...harness,
      request,
    };
  }

  it.each([false, true])(
    "captures non-git turn boundary on turn.completed (standalone=%s)",
    async (standalone) => {
      const harness = await createHarness({ standalone });
      const createdAt = "2026-01-01T00:00:00.000Z";

      harness.provider.emit({
        type: "turn.completed",
        eventId: EventId.make("evt-turn-boundary-1"),
        provider: ProviderDriverKind.make("codex"),
        createdAt,
        threadId: ThreadId.make("thread-1"),
        turnId: asTurnId("turn-1"),
        payload: { state: "completed" },
      });

      const thread = await waitForThread(
        harness.readModel,
        (entry) => entry.checkpoints.length === 1,
      );
      expect(thread.checkpoints[0]).toMatchObject({
        turnId: "turn-1",
        checkpointTurnCount: 1,
        checkpointRef: turnBoundaryCheckpointRef(ThreadId.make("thread-1"), 1),
        status: "ready",
        files: [],
      });
    },
  );

  it("skips Claude turn boundary on zero-turn execution failure and captures once native turnCount advances", async () => {
    const harness = await createHarness({
      providerName: ProviderDriverKind.make("claudeAgent"),
      resumeCursor: { resume: "71000000-0000-4000-8000-000000000001", turnCount: 0 },
    });
    const threadId = ThreadId.make("thread-1");
    const createdAt = "2026-01-01T00:00:00.000Z";

    // Failed turn without advancing Claude native turnCount -> no boundary emitted.
    harness.provider.emit({
      type: "turn.completed",
      eventId: EventId.make("evt-claude-zero-turn"),
      provider: ProviderDriverKind.make("claudeAgent"),
      createdAt,
      threadId,
      turnId: asTurnId("turn-zero"),
      payload: { state: "failed" },
    });
    await harness.drain();
    expect((await harness.readModel()).threads[0]?.checkpoints).toEqual([]);

    // Next real turn advances native turnCount to 1 -> boundary 1 emitted.
    harness.provider.setSessions([
      {
        provider: ProviderDriverKind.make("claudeAgent"),
        status: "ready",
        runtimeMode: "full-access",
        threadId,
        cwd: harness.cwd,
        resumeCursor: { resume: "71000000-0000-4000-8000-000000000001", turnCount: 1 },
        createdAt,
        updatedAt: createdAt,
      },
    ]);
    harness.provider.emit({
      type: "turn.completed",
      eventId: EventId.make("evt-claude-real-turn"),
      provider: ProviderDriverKind.make("claudeAgent"),
      createdAt: "2026-01-01T00:00:05.000Z",
      threadId,
      turnId: asTurnId("turn-real-1"),
      payload: { state: "completed" },
    });
    const thread = await waitForThread(
      harness.readModel,
      (entry) => entry.checkpoints.length === 1,
    );
    expect(thread.checkpoints[0]?.checkpointTurnCount).toBe(1);
    expect(thread.checkpoints[0]?.turnId).toBe("turn-real-1");
  });

  it("ignores unseen native completions after project association changes without a new request", async () => {
    const harness = await createHarness();
    const threadId = ThreadId.make("thread-1");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("fence-clear-project"),
        threadId,
        projectId: null,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("fence-set-project"),
        threadId,
        projectId: asProjectId("project-1"),
      }),
    );
    await harness.drain();

    harness.provider.emit({
      type: "turn.completed",
      eventId: EventId.make("evt-unrequested-after-move"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:01:00.000Z",
      threadId,
      turnId: asTurnId("historical-turn"),
      payload: { state: "completed" },
    });
    await harness.drain();
    expect((await harness.readModel()).threads[0]?.checkpoints).toEqual([]);
  });

  it("waits for provider ingestion quiescence before dispatching terminal turn diff completion", async () => {
    const receiptAwaited = Effect.runSync(Deferred.make<void>());
    const releaseReceipt = Effect.runSync(Deferred.make<void>());
    const runtimeReceiptBusLayer = Layer.succeed(RuntimeReceiptBus, {
      publish: () => Effect.void,
      awaitTurnIngestionQuiesced: (input) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(receiptAwaited, undefined);
          yield* Deferred.await(releaseReceipt);
          return {
            type: "provider.turn.ingestion-quiesced" as const,
            threadId: input.threadId,
            turnId: input.turnId,
            provider: input.provider,
            ...(input.providerInstanceId ? { providerInstanceId: input.providerInstanceId } : {}),
            sourceEventId: EventId.make("evt-controlled-ingestion-quiesced"),
            createdAt: "2026-01-01T00:00:00.000Z",
          };
        }),
      streamEventsForTest: Stream.empty,
    });
    const harness = await createHarness({
      autoPublishIngestionReceipt: false,
      runtimeReceiptBusLayer,
    });
    const createdAt = "2026-01-01T00:00:00.000Z";

    harness.provider.emit({
      type: "turn.completed",
      eventId: EventId.make("evt-turn-completed-waits-for-ingestion"),
      provider: ProviderDriverKind.make("codex"),
      createdAt,
      threadId: ThreadId.make("thread-1"),
      turnId: asTurnId("turn-waits-for-ingestion"),
      payload: { state: "completed" },
    });

    await Effect.runPromise(Deferred.await(receiptAwaited).pipe(Effect.timeout("2 seconds")));
    const eventsBeforeReceipt = await Effect.runPromise(
      Stream.runCollect(harness.engine.readEvents(0)).pipe(
        Effect.map((chunk) => Array.from(chunk)),
      ),
    );
    expect(eventsBeforeReceipt.some((event) => event.type === "thread.turn-diff-completed")).toBe(
      false,
    );

    await Effect.runPromise(Deferred.succeed(releaseReceipt, undefined));

    await waitForEvent(harness.engine, (event) => event.type === "thread.turn-diff-completed");
    const thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.latestTurn?.turnId === "turn-waits-for-ingestion" && entry.checkpoints.length === 1,
    );
    expect(thread.checkpoints[0]?.checkpointTurnCount).toBe(1);
  });

  it("ignores auxiliary thread turn completion while primary turn is active", async () => {
    const harness = await createHarness();
    const threadId = ThreadId.make("thread-1");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-active-turn"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: asTurnId("primary-turn"),
          lastError: null,
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );

    harness.provider.emit({
      type: "turn.completed",
      eventId: EventId.make("evt-aux-turn"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:01.000Z",
      threadId,
      turnId: asTurnId("auxiliary-turn"),
      payload: { state: "completed" },
    });
    await harness.drain();
    expect((await harness.readModel()).threads[0]?.checkpoints).toEqual([]);
  });

  it.each([
    { provider: "codex", standalone: false },
    { provider: "codex", standalone: true },
    { provider: "grok", standalone: false },
    { provider: "opencode", standalone: true },
  ] as const)(
    "executes conversation-only revert for $provider (standalone=$standalone)",
    async ({ provider, standalone }) => {
      const harness = await createRewindHarness(
        ProviderDriverKind.make(provider),
        [1, 2],
        undefined,
        { standalone },
      );

      await harness.request(1);
      await waitForEvent(harness.engine, (event) => event.type === "thread.reverted");
      await harness.drain();

      const thread = await waitForThread(
        harness.readModel,
        (entry) => entry.checkpoints.length === 1,
      );
      expect(thread.latestTurn?.turnId).toBe("native-turn-1");
      expect(harness.provider.rollbackConversation).toHaveBeenCalledExactlyOnceWith({
        threadId: ThreadId.make("thread-1"),
        numTurns: 1,
      });
    },
  );

  it.each([false, true])(
    "settles the queue barrier after definite rollback refusal and keeps it busy on unknown outcomes (uncertain=%s)",
    async (uncertain) => {
      const harness = await createRewindHarness(ProviderDriverKind.make("codex"), [1, 2]);
      const threadId = ThreadId.make("thread-1");
      const createdAt = "2026-01-01T00:00:00.000Z";
      const error = uncertain
        ? new ProviderAdapterRewindOutcomeUnknownError({})
        : new ProviderAdapterRequestError({
            provider: "codex",
            method: "rollbackThread",
            detail: "Codex rollback rejected.",
          });
      harness.provider.rollbackConversation.mockReturnValue(Effect.fail(error));

      const dispatch = vi.spyOn(harness.engine, "dispatch");
      const request = await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.checkpoint.revert",
          commandId: CommandId.make("cmd-rewind-failure-request"),
          threadId,
          turnCount: 1,
          createdAt,
        }),
      );
      await harness.drain();

      const thread = (await harness.readModel()).threads[0];
      const failure = thread?.activities.find(
        (activity) => activity.kind === "checkpoint.revert.failed",
      );
      expect(failure?.payload).toEqual({
        turnCount: 1,
        detail: error.message,
        ...(uncertain ? {} : { requestSequence: request.sequence, outcome: "unchanged" }),
      });
      expect(await Effect.runPromise(isThreadBusyForFollowUpDispatch(harness.sql, threadId))).toBe(
        uncertain,
      );
      expect(
        dispatch.mock.calls.some(([command]) => command.type === "thread.revert.complete"),
      ).toBe(false);
      expect(thread?.checkpoints).toHaveLength(2);

      if (uncertain) {
        // A subsequent request definitively refused before mutation must not
        // clear the earlier unresolved request, even on the very same chat.
        const refused = await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.checkpoint.revert",
            commandId: CommandId.make("cmd-rewind-refused-out-of-range"),
            threadId,
            turnCount: 3,
            createdAt,
          }),
        );
        await harness.drain();
        expect((await harness.readModel()).threads[0]?.activities).toContainEqual(
          expect.objectContaining({
            kind: "checkpoint.revert.failed",
            payload: expect.objectContaining({
              requestSequence: refused.sequence,
              outcome: "unchanged",
            }),
          }),
        );
        expect(
          await Effect.runPromise(isThreadBusyForFollowUpDispatch(harness.sql, threadId)),
        ).toBe(true);
      }
    },
  );

  it("resolves a cold/stopped provider from provider_session_runtime and reverts cleanly", async () => {
    const harness = await createRewindHarness(ProviderDriverKind.make("codex"), [1, 2], undefined, {
      hasSession: false,
    });
    const threadId = ThreadId.make("thread-1");
    await Effect.runPromise(harness.sql`
      INSERT INTO provider_session_runtime
        (thread_id,provider_name,provider_instance_id,adapter_key,runtime_mode,status,last_seen_at,runtime_payload_json)
      VALUES (${threadId},'codex',${ProviderInstanceId.make("codex")},'codex','full-access','stopped',
        '2026-01-01T00:00:00.000Z','{}')
    `);

    await harness.request(1);
    await waitForEvent(harness.engine, (event) => event.type === "thread.reverted");
    await harness.drain();

    expect(harness.provider.rollbackConversation).toHaveBeenCalledExactlyOnceWith({
      threadId,
      numTurns: 1,
    });
  });

  it.each(["gemini", "axiom"] as const)(
    "refuses conversation revert for unsupported provider %s",
    async (providerName) => {
      const harness = await createRewindHarness(ProviderDriverKind.make(providerName), [1, 2]);
      await harness.request(1);
      await harness.drain();

      // The global snapshot deliberately redacts private activity payloads.
      // Use the chat's own detail query to check the exact refusal for both providers.
      const thread = Option.getOrThrow(
        await Effect.runPromise(
          harness.snapshotQuery.getThreadDetailById(ThreadId.make("thread-1")),
        ),
      );
      expect(harness.provider.rollbackConversation).not.toHaveBeenCalled();
      expect(harness.provider.prepareConversationRollback).not.toHaveBeenCalled();
      expect(thread.activities).toContainEqual(
        expect.objectContaining({
          kind: "checkpoint.revert.failed",
          payload: expect.objectContaining({
            turnCount: 1,
            detail: "This provider does not support reverting messages.",
            outcome: "unchanged",
          }),
        }),
      );
    },
  );

  it("executes prepared transactional revert and emits thread.reverted for claude sessions", async () => {
    const harness = await createRewindHarness(ProviderDriverKind.make("claudeAgent"), [1, 2]);
    await harness.request(1);
    await waitForEvent(harness.engine, (event) => event.type === "thread.reverted");
    await harness.drain();

    expect(harness.provider.rollbackConversation).not.toHaveBeenCalled();
    const prepared = harness.provider.prepareConversationRollback.mock.calls[0]?.[0];
    expect(prepared).toEqual({
      threadId: ThreadId.make("thread-1"),
      numTurns: 1,
      operationId: expect.any(String),
      expectedControlSequence: expect.any(Number),
      firstRemovedTurnId: asTurnId("native-turn-2"),
      retainedTurnCount: 1,
    });
    expect(harness.provider.commitConversationRollback).toHaveBeenCalledExactlyOnceWith({
      threadId: ThreadId.make("thread-1"),
      operationId: prepared?.operationId,
    });
    expect(harness.provider.finishConversationRollback).toHaveBeenCalledExactlyOnceWith({
      threadId: ThreadId.make("thread-1"),
      operationId: prepared?.operationId,
      outcome: "committed",
      completionCommandId: expect.any(String),
    });
  });

  it("drains ingestion after Claude preparation and bounds stuck drains without committing", async (context) => {
    const drainEntered = Effect.runSync(Deferred.make<void>());
    const timerEntered = Effect.runSync(Deferred.make<void>());
    const expire = Effect.runSync(Deferred.make<void>());
    const releaseHeld = () => {
      Deferred.doneUnsafe(expire, Effect.void);
    };
    const lifetime = ownControlledRewind(context, releaseHeld, "drain-timeout");
    const liveClock = Effect.runSync(Effect.service(Clock.Clock));
    let controlledTimers = 0;
    const harness = await lifetime.acquire(() =>
      createRewindHarness(
        ProviderDriverKind.make("claudeAgent"),
        [1, 2],
        Deferred.succeed(drainEntered, undefined).pipe(Effect.andThen(Effect.never)),
        {
          rewindLifetime: lifetime,
          testClock: {
            currentTimeMillisUnsafe: () => liveClock.currentTimeMillisUnsafe(),
            currentTimeNanosUnsafe: () => liveClock.currentTimeNanosUnsafe(),
            monotonicTimeNanosUnsafe: () => liveClock.monotonicTimeNanosUnsafe(),
            currentTimeMillis: liveClock.currentTimeMillis,
            currentTimeNanos: liveClock.currentTimeNanos,
            monotonicTimeNanos: liveClock.monotonicTimeNanos,
            sleep: (duration) =>
              Duration.toMillis(duration) === 30_000
                ? Effect.sync(() => {
                    controlledTimers += 1;
                    lifetime.record("timer-registered");
                  }).pipe(
                    Effect.andThen(Deferred.succeed(timerEntered, undefined)),
                    Effect.andThen(Deferred.await(expire)),
                  )
                : liveClock.sleep(duration),
          },
        },
      ),
    );
    try {
      await lifetime.acquire(() => harness.request());
      await lifetime.observe(Deferred.await(drainEntered).pipe(Effect.timeout("5 seconds")));
      await lifetime.observe(Deferred.await(timerEntered).pipe(Effect.timeout("5 seconds")));
      expect(controlledTimers).toBe(1);
    } finally {
      releaseHeld();
      if (!lifetime.isRetired()) {
        await harness.drain();
      }
    }
    lifetime.assertActive();
    expect(harness.provider.prepareConversationRollback).toHaveBeenCalledTimes(1);
    expect(harness.provider.commitConversationRollback).not.toHaveBeenCalled();
    expect(harness.provider.finishConversationRollback).not.toHaveBeenCalled();
    expect((await harness.readModel()).threads[0]?.activities).toContainEqual(
      expect.objectContaining({
        kind: "checkpoint.revert.failed",
        payload: { turnCount: 1, detail: new ProviderAdapterRewindOutcomeUnknownError({}).message },
      }),
    );
  });

  it("retires controlled rewind observers without admitting late acquisition", async (context) => {
    const preparation = Effect.runSync(Deferred.make<void>());
    let released = false;
    const lifetime = ownControlledRewind(context, () => {
      released = true;
    });
    const observation = lifetime.observe(Deferred.await(preparation));
    await lifetime.cleanup();
    expect(released).toBe(true);
    await expect(observation).rejects.toThrow();
    await expect(lifetime.observe(Effect.void)).rejects.toThrow(
      "Controlled rewind fixture retired.",
    );
  });

  it("does not recreate a removed turn from a retired native generation with an old terminal receipt", async () => {
    const harness = await createRewindHarness(ProviderDriverKind.make("claudeAgent"), [1, 2]);
    await harness.request();
    await harness.drain();
    const threadId = ThreadId.make("thread-1");
    const instanceId = ProviderInstanceId.make("claude-fixture");
    const original = {
      threadId,
      provider: "claudeAgent",
      providerInstanceId: instanceId,
      status: "ready",
      runtimeMode: "full-access",
      subagentRuntimeId: "retired-generation",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    await Effect.runPromise(harness.sql`
      INSERT INTO provider_session_runtime
        (thread_id,provider_name,provider_instance_id,adapter_key,runtime_mode,status,last_seen_at,runtime_payload_json)
      VALUES (${threadId},'claudeAgent',${instanceId},'fixture','full-access','ready',
        '2026-01-01T00:00:00.000Z',${encodeJsonString({ subagentRuntimeId: "fresh-generation" })})
    `);
    await Effect.runPromise(harness.sql`
      INSERT INTO provider_conversation_rewinds
        (thread_id,operation_id,phase,provider_instance_id,runtime_id,expected_control_sequence,
          retained_turn_count,removed_turn_count,first_removed_turn_id,original_session_json,candidate_session_json)
      VALUES (${threadId},${crypto.randomUUID()},'finished',${instanceId},'retired-generation',0,
        1,1,'native-turn-2',${encodeJsonString(original)},NULL)
    `);

    const retiredTerminal: LegacyProviderRuntimeEvent = {
      type: "turn.completed",
      eventId: EventId.make("retired-terminal"),
      threadId,
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: instanceId,
      subagentRuntimeId: "retired-generation",
      turnId: "native-turn-2",
      createdAt: "2026-01-01T00:00:00.000Z",
      payload: { state: "completed" },
    };
    await harness.publishIngestionReceipt(retiredTerminal);
    harness.provider.emit(retiredTerminal);

    const freshTerminal: LegacyProviderRuntimeEvent = {
      type: "turn.completed",
      eventId: EventId.make("fresh-terminal"),
      threadId,
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: instanceId,
      subagentRuntimeId: "fresh-generation",
      turnId: "turn-fresh",
      createdAt: "2026-01-01T00:00:01.000Z",
      payload: { state: "completed" },
    };
    await harness.publishIngestionReceipt(freshTerminal);
    harness.provider.emit(freshTerminal);

    const settled = await waitForThread(harness.readModel, (entry) =>
      entry.checkpoints.some((checkpoint) => checkpoint.turnId === "turn-fresh"),
    );
    expect(settled.checkpoints.map((checkpoint) => checkpoint.turnId)).toEqual([
      "native-turn-1",
      "turn-fresh",
    ]);
  });

  it("preserves fence when a newer control arrives after native commit", async () => {
    const harness = await createRewindHarness();
    const threadId = ThreadId.make("thread-1");
    harness.provider.commitConversationRollback.mockImplementation(() =>
      harness.engine
        .dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make("newer-control-after-native-commit"),
          threadId,
          runtimeMode: "full-access",
          createdAt: "2026-01-01T00:00:02.000Z",
        })
        .pipe(Effect.orDie, Effect.asVoid),
    );
    const dispatch = vi.spyOn(harness.engine, "dispatch");
    await harness.request();
    await harness.drain();
    expect(harness.provider.commitConversationRollback).toHaveBeenCalledTimes(1);
    expect(harness.provider.finishConversationRollback).not.toHaveBeenCalled();
    const prepared = harness.provider.prepareConversationRollback.mock.calls[0]?.[0];
    const complete = dispatch.mock.calls.find(
      ([command]) => command.type === "thread.revert.complete",
    )?.[0];
    expect(complete).toMatchObject({ expectedControlSequence: prepared?.expectedControlSequence });
    const thread = (await harness.readModel()).threads[0]!;
    expect(thread.checkpoints).toHaveLength(2);
    expect(thread.runtimeMode).toBe("full-access");
    expect(thread.activities).toContainEqual(
      expect.objectContaining({ kind: "checkpoint.revert.failed" }),
    );
  });

  it.each([
    { label: "the current checkpoint has no removed history", turnCounts: [1, 2], target: 2 },
    { label: "the exact first removed turn is missing", turnCounts: [1, 3], target: 1 },
  ])("refuses Claude rewind when $label", async ({ turnCounts, target }) => {
    const harness = await createRewindHarness(ProviderDriverKind.make("claudeAgent"), turnCounts);
    await harness.request(target);
    await harness.drain();
    expect(harness.provider.prepareConversationRollback).not.toHaveBeenCalled();
    expect(harness.provider.rollbackConversation).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "settles the queue barrier when Claude preparation refuses (unknown=%s)",
    async (unknown) => {
      const harness = await createRewindHarness();
      const failure = unknown
        ? new ProviderAdapterRewindOutcomeUnknownError({})
        : new ProviderAdapterRequestError({
            provider: "claudeAgent",
            method: "prepareConversationRollback",
            detail: "Native tree is not idle.",
          });
      harness.provider.prepareConversationRollback.mockReturnValue(Effect.fail(failure));
      await harness.request();
      await harness.drain();
      expect(harness.provider.commitConversationRollback).not.toHaveBeenCalled();
      expect(harness.provider.finishConversationRollback).not.toHaveBeenCalled();
      expect(
        await Effect.runPromise(
          isThreadBusyForFollowUpDispatch(harness.sql, ThreadId.make("thread-1")),
        ),
      ).toBe(unknown);
    },
  );

  it.each([
    "native commit refused",
    "native commit unknown",
    "projection failed",
    "finish acknowledgement unknown",
  ] as const)("handles Claude rewind failure scenario: %s", async (scenario) => {
    const harness = await createRewindHarness();
    const dispatch = harness.engine.dispatch;
    if (scenario === "native commit refused") {
      harness.provider.commitConversationRollback.mockReturnValue(
        Effect.fail(
          new ProviderAdapterRequestError({
            provider: "claudeAgent",
            method: "commitConversationRollback",
            detail: "Controlled commit refusal.",
          }),
        ),
      );
    } else if (scenario === "native commit unknown") {
      harness.provider.commitConversationRollback.mockReturnValue(
        Effect.fail(new ProviderAdapterRewindOutcomeUnknownError({})),
      );
    } else if (scenario === "finish acknowledgement unknown") {
      harness.provider.finishConversationRollback.mockReturnValue(
        Effect.fail(new ProviderAdapterRewindOutcomeUnknownError({})),
      );
    } else {
      vi.spyOn(harness.engine, "dispatch").mockImplementation((command) =>
        command.type === "thread.revert.complete"
          ? Effect.fail(
              new OrchestrationCommandInvariantError({
                commandType: command.type,
                detail: "Controlled projection failure.",
              }),
            )
          : dispatch(command),
      );
    }

    await harness.request();
    await harness.drain();
    const retained = [
      "native commit unknown",
      "projection failed",
      "finish acknowledgement unknown",
    ].includes(scenario);
    if (scenario !== "finish acknowledgement unknown") {
      expect(
        await Effect.runPromise(
          isThreadBusyForFollowUpDispatch(harness.sql, ThreadId.make("thread-1")),
        ),
      ).toBe(retained);
    }

    if (scenario === "native commit refused") {
      expect(harness.provider.finishConversationRollback).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ outcome: "aborted" }),
      );
    } else if (scenario === "finish acknowledgement unknown") {
      expect(harness.provider.finishConversationRollback).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ outcome: "committed" }),
      );
    } else {
      expect(harness.provider.finishConversationRollback).not.toHaveBeenCalled();
    }
    const snapshot = await harness.readModel();
    expect(snapshot.threads[0]?.checkpoints).toHaveLength(
      scenario === "finish acknowledgement unknown" ? 1 : 2,
    );
    expect(snapshot.threads[0]?.activities).toContainEqual(
      expect.objectContaining({ kind: "checkpoint.revert.failed" }),
    );
  });

  it("processes consecutive revert requests with deterministic rollback sequencing", async () => {
    const harness = await createRewindHarness(ProviderDriverKind.make("codex"), [1, 2]);
    await harness.request(1);
    await harness.request(0);
    await harness.drain();

    expect(harness.provider.rollbackConversation).toHaveBeenCalledTimes(2);
    expect(harness.provider.rollbackConversation.mock.calls[0]?.[0]).toEqual({
      threadId: ThreadId.make("thread-1"),
      numTurns: 1,
    });
    expect(harness.provider.rollbackConversation.mock.calls[1]?.[0]).toEqual({
      threadId: ThreadId.make("thread-1"),
      numTurns: 1,
    });
  });

  it("appends an error activity and releases the queue when revert is requested without an active or bound provider", async () => {
    const harness = await createHarness({ hasSession: false });
    const createdAt = "2026-01-01T00:00:00.000Z";
    const threadId = ThreadId.make("thread-1");
    const itemId = FollowUpQueueItemId.make("queued-after-refusal");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.diff.complete",
        commandId: CommandId.make("cmd-diff-no-provider"),
        threadId,
        turnId: asTurnId("turn-1"),
        checkpointTurnCount: 1,
        checkpointRef: turnBoundaryCheckpointRef(threadId, 1),
        status: "ready",
        files: [],
        createdAt,
        completedAt: createdAt,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.follow-up.enqueue",
        commandId: CommandId.make("cmd-revert-enqueue"),
        threadId,
        itemId,
        promptText: "Send after a definite refusal",
        attachments: [],
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
        runtimeMode: "full-access",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        createdAt,
      }),
    );
    const request = await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.checkpoint.revert",
        commandId: CommandId.make("cmd-revert-no-session"),
        threadId,
        turnCount: 0,
        createdAt,
      }),
    );

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some((activity) => activity.kind === "checkpoint.revert.failed"),
    );
    expect(thread.activities).toContainEqual(
      expect.objectContaining({
        kind: "checkpoint.revert.failed",
        payload: {
          turnCount: 0,
          detail: "No provider session is bound to this thread.",
          requestSequence: request.sequence,
          outcome: "unchanged",
        },
      }),
    );
    expect(harness.provider.rollbackConversation).not.toHaveBeenCalled();
    // Exercise the same writer-locked dispatch as the reactor. The original
    // control remains the head and no synthetic thread.reverted is required.
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.follow-up.dispatch",
        commandId: CommandId.make("server:test-dispatch-after-refusal"),
        threadId,
        itemId,
        expectedRevision: 1,
        expectedControlSequence: request.sequence,
        createdAt,
      }),
    );
    expect((await harness.readModel()).threads[0]?.messages).toContainEqual(
      expect.objectContaining({ id: itemId, role: "user" }),
    );
  });
});
