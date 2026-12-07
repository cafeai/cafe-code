import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ProjectId,
  ThreadId,
  TurnId,
  ProviderDriverKind,
  ProviderInstanceId,
  SubagentRuntimeId,
  type OrchestrationLiveWork,
  type ProviderReapIdleSessionInput,
} from "@cafecode/contracts";
import { ProviderDaemonHttpStatusError } from "@cafecode/shared/providerDaemonHttp";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ThreadDetailSubscriptionRegistryLive } from "../../orchestration/Layers/ThreadDetailSubscriptionRegistry.ts";
import { ProjectionSnapshotQuery } from "../../orchestration/Services/ProjectionSnapshotQuery.ts";
import {
  ThreadDetailSubscriptionRegistry,
  type ThreadDetailSubscriptionSnapshot,
} from "../../orchestration/Services/ThreadDetailSubscriptionRegistry.ts";
import { SqlitePersistenceTest } from "../../persistence/Sqlite.test.fixture.ts";
import { ProviderSessionRuntimeRepositoryLive } from "../../persistence/Layers/ProviderSessionRuntime.ts";
import { ProviderSessionRuntimeRepository } from "../../persistence/Services/ProviderSessionRuntime.ts";
import {
  ProviderAdapterRequestError,
  ProviderSessionDirectoryPersistenceError,
  ProviderSessionNotFoundError,
  ProviderValidationError,
} from "../Errors.ts";
import { ProviderSessionReaper } from "../Services/ProviderSessionReaper.ts";
import { ProviderService, type ProviderServiceShape } from "../Services/ProviderService.ts";
import { ProviderSessionDirectoryLive } from "./ProviderSessionDirectory.ts";
import {
  isDefinitePreExecutionReapRefusal,
  makeProviderSessionReaperLive,
} from "./ProviderSessionReaper.ts";

const defaultModelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5-codex",
} as const;

const unsupported = () => Effect.die(new Error("Unsupported provider call in test")) as never;

function makeReadModel(
  threads: ReadonlyArray<{
    readonly id: ThreadId;
    readonly liveWork?: OrchestrationLiveWork;
    readonly hasPendingApprovals?: boolean;
    readonly hasPendingUserInput?: boolean;
    readonly session: {
      readonly threadId: ThreadId;
      readonly status: "starting" | "running" | "ready" | "interrupted" | "stopped" | "error";
      readonly providerName: "codex" | "claudeAgent" | "gemini";
      readonly providerInstanceId?: ProviderInstanceId;
      readonly subagentRuntimeId?: SubagentRuntimeId;
      readonly runtimeMode: "approval-required" | "full-access" | "auto-accept-edits";
      readonly activeTurnId: TurnId | null;
      readonly lastError: string | null;
      readonly updatedAt: string;
    } | null;
  }>,
) {
  const now = "2026-01-01T00:00:00.000Z";
  const projectId = ProjectId.make("project-provider-session-reaper");

  return {
    snapshotSequence: 0,
    updatedAt: now,
    projects: [
      {
        id: projectId,
        title: "Provider Reaper Project",
        workspaceRoot: "/tmp/provider-reaper-project",
        defaultModelSelection,
        scripts: [],
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      },
    ],
    threads: threads.map((thread) => ({
      id: thread.id,
      projectId,
      title: `Thread ${thread.id}`,
      modelSelection: defaultModelSelection,
      interactionMode: "default" as const,
      runtimeMode: "full-access" as const,
      branch: null,
      worktreePath: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      latestUserMessageAt: null,
      hasPendingApprovals: thread.hasPendingApprovals ?? false,
      hasPendingUserInput: thread.hasPendingUserInput ?? false,
      ...(thread.liveWork ? { liveWork: thread.liveWork } : {}),
      hasActionableProposedPlan: false,
      latestTurn: null,
      messages: [],
      session: thread.session,
      activities: [],
      proposedPlans: [],
      checkpoints: [],
      deletedAt: null,
    })),
  };
}

describe("ProviderSessionReaper", () => {
  let runtime: ManagedRuntime.ManagedRuntime<
    ProviderSessionReaper | ProviderSessionRuntimeRepository | ThreadDetailSubscriptionRegistry,
    unknown
  > | null = null;

  afterEach(async () => {
    if (runtime) {
      await runtime.dispose();
    }
    runtime = null;
  });

  async function createHarness(input: {
    readonly readModel: ReturnType<typeof makeReadModel>;
    readonly inactivityThresholdMs?: number;
    readonly useRealSubscriptionRegistry?: boolean;
    readonly onGetThreadShellById?: (threadId: ThreadId, callIndex: number) => Effect.Effect<void>;
    readonly threadDetailSubscriptionSnapshot?: (
      threadId: ThreadId,
    ) => ThreadDetailSubscriptionSnapshot;
    readonly stopSessionImplementation?: (input: {
      readonly threadId: ThreadId;
    }) => ReturnType<ProviderServiceShape["stopSession"]>;
    readonly idleSessionImplementations?: Pick<
      ProviderServiceShape,
      | "reapIdleGeminiSession"
      | "reapIdleClaudeSession"
      | "reapIdleCodexSession"
      | "fenceIdleCodexReap"
    >;
  }) {
    const stoppedThreadIds = new Set<ThreadId>();
    const stopSession = vi.fn<ProviderServiceShape["stopSession"]>(
      (request) =>
        (input.stopSessionImplementation
          ? input.stopSessionImplementation(request)
          : Effect.sync(() => {
              stoppedThreadIds.add(request.threadId);
            })) as ReturnType<ProviderServiceShape["stopSession"]>,
    );
    const providerService: ProviderServiceShape = {
      startSession: () => unsupported(),
      forkSession: () => unsupported(),
      discardSessionFork: () => unsupported(),
      sendTurn: () => unsupported(),
      steerTurn: () => unsupported(),
      interruptTurn: () => unsupported(),
      respondToRequest: () => unsupported(),
      respondToUserInput: () => unsupported(),
      snoozeUserInput: () => unsupported(),
      stopSession,
      ...input.idleSessionImplementations,
      quiesceThreadForHardDelete: () => unsupported(),
      restartProviderRuntime: () => unsupported(),
      listSessions: () => Effect.succeed([]),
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
      rollbackConversation: () => unsupported(),
      readSubagentDetail: () => unsupported(),
      streamEvents: Stream.empty,
    };
    const threadDetailSubscriptionRegistry = {
      retain: () => Effect.void,
      release: () => Effect.void,
      snapshot: (threadId: ThreadId) =>
        Effect.sync(
          () =>
            input.threadDetailSubscriptionSnapshot?.(threadId) ?? {
              subscriberCount: 0,
              noSubscribersSinceMs: Date.parse("2026-04-14T00:00:00.000Z"),
            },
        ),
    };

    const threadDetailSubscriptionRegistryLayer = input.useRealSubscriptionRegistry
      ? ThreadDetailSubscriptionRegistryLive
      : Layer.succeed(ThreadDetailSubscriptionRegistry, threadDetailSubscriptionRegistry);
    let threadShellReadCount = 0;

    const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
      Layer.provide(SqlitePersistenceTest),
    );
    const providerSessionDirectoryLayer = ProviderSessionDirectoryLive.pipe(
      Layer.provide(runtimeRepositoryLayer),
    );
    const layer = makeProviderSessionReaperLive({
      inactivityThresholdMs: input.inactivityThresholdMs ?? 1_000,
      sweepIntervalMs: 60_000,
    }).pipe(
      Layer.provideMerge(providerSessionDirectoryLayer),
      Layer.provideMerge(runtimeRepositoryLayer),
      Layer.provideMerge(Layer.succeed(ProviderService, providerService)),
      Layer.provideMerge(threadDetailSubscriptionRegistryLayer),
      Layer.provideMerge(
        Layer.succeed(ProjectionSnapshotQuery, {
          hasActiveDesktopWork: () => Effect.succeed(false),
          getCommandReadModel: () => Effect.die("unused"),
          getSnapshot: () => Effect.die("unused"),
          getShellSnapshot: () => Effect.die("unused"),
          getArchivedShellSnapshot: () => Effect.die("unused"),
          getDeletedShellSnapshot: () => Effect.die("unused"),
          getThreadForkSourceVersion: () => Effect.succeed(0),
          hasPendingContextBootstrap: () => Effect.succeed(false),
          getThreadForkMessageCount: () => Effect.succeed(0),
          getSnapshotSequence: () =>
            Effect.succeed({ snapshotSequence: input.readModel.snapshotSequence }),
          getCounts: () => Effect.die("unused"),
          getActiveProjectByWorkspaceRoot: () => Effect.die("unused"),
          getProjectShellById: () => Effect.die("unused"),
          getFirstActiveThreadIdByProjectId: () => Effect.die("unused"),
          getThreadCheckpointContext: () => Effect.die("unused"),
          getThreadShellById: (threadId) =>
            Effect.gen(function* () {
              threadShellReadCount += 1;
              if (input.onGetThreadShellById) {
                yield* input.onGetThreadShellById(threadId, threadShellReadCount);
              }
              const found = input.readModel.threads.find((thread) => thread.id === threadId);
              return found ? Option.some(found) : Option.none();
            }),
          getPostTerminalStaleSteerCandidates: () => Effect.die("unused"),
          getPostTerminalStaleSteerCandidateThreadIds: () => Effect.die("unused"),
          getCodexSteerAcceptanceEvidence: () => Effect.die("unused"),
          getUnsettledCodexSteerIntentEvents: () => Effect.die("unused"),
          getCodexSteerIntentRecoveryBarriers: () => Effect.die("unused"),
          getThreadTurnActivityPage: () => Effect.die("unused"),
          getThreadActivityDiagnostic: () => Effect.die("unused"),
          getThreadContextWindowActivity: () => Effect.die("unused"),
          getThreadAsyncQuestionActivitiesPage: () => Effect.die("unused"),
          getThreadAsyncQuestionActivity: () => Effect.die("unused"),
          getThreadQuestionContextById: () => Effect.die("unused"),
          getThreadTurnWorkLogPresence: () => Effect.die("unused"),
          hasThreadTurnSubagentActivity: () => Effect.die("unused"),
          getThreadWorkStatusById: () => Effect.die("unused management status read"),
          getThreadMessageTail: () => Effect.die("unused management message read"),
          getThreadDetailById: () => Effect.die("unused"),
          getThreadDetailSnapshotById: () => Effect.die("unused"),
        }),
      ),
      Layer.provideMerge(SqlitePersistenceTest),
      Layer.provideMerge(NodeServices.layer),
    );

    runtime = ManagedRuntime.make(layer);
    return { stopSession, stoppedThreadIds };
  }

  it("leaves a stale Claude session alive when the provider cannot check native idleness", async () => {
    const threadId = ThreadId.make("thread-reaper-stale");
    const providerInstanceId = ProviderInstanceId.make("claude-reaper");
    const runtimeId = SubagentRuntimeId.make("be87bfb6-1802-48d4-898a-f0d4fe976a00");
    const now = "2026-01-01T00:00:00.000Z";
    const harness = await createHarness({
      readModel: makeReadModel([
        {
          id: threadId,
          session: {
            threadId,
            status: "ready",
            providerName: "claudeAgent",
            providerInstanceId,
            subagentRuntimeId: runtimeId,
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
        },
      ]),
    });
    const repository = await runtime!.runPromise(Effect.service(ProviderSessionRuntimeRepository));

    await runtime!.runPromise(
      repository.upsert({
        threadId,
        providerName: "claudeAgent",
        providerInstanceId,
        adapterKey: "claudeAgent",
        runtimeMode: "full-access",
        status: "running",
        lastSeenAt: "2026-04-14T00:00:00.000Z",
        resumeCursor: {
          opaque: "resume-stale",
        },
        runtimePayload: { subagentRuntimeId: runtimeId },
      }),
    );

    const reaper = await runtime!.runPromise(Effect.service(ProviderSessionReaper));
    await runtime!.runPromise(reaper.runSweepOnce);

    expect(harness.stopSession).not.toHaveBeenCalled();
    const remaining = await runtime!.runPromise(repository.getByThreadId({ threadId }));
    expect(Option.getOrThrow(remaining).status).toBe("running");
  });

  it("skips stale sessions when the thread still has an active turn", async () => {
    const threadId = ThreadId.make("thread-reaper-active-turn");
    const turnId = TurnId.make("turn-reaper-active");
    const now = "2026-01-01T00:00:00.000Z";
    const harness = await createHarness({
      readModel: makeReadModel([
        {
          id: threadId,
          session: {
            threadId,
            status: "running",
            providerName: "claudeAgent",
            runtimeMode: "full-access",
            activeTurnId: turnId,
            lastError: null,
            updatedAt: now,
          },
        },
      ]),
    });
    const repository = await runtime!.runPromise(Effect.service(ProviderSessionRuntimeRepository));

    await runtime!.runPromise(
      repository.upsert({
        threadId,
        providerName: "claudeAgent",
        providerInstanceId: null,
        adapterKey: "claudeAgent",
        runtimeMode: "full-access",
        status: "running",
        lastSeenAt: "2026-04-14T00:00:00.000Z",
        resumeCursor: {
          opaque: "resume-active-turn",
        },
        runtimePayload: null,
      }),
    );

    const reaper = await runtime!.runPromise(Effect.service(ProviderSessionReaper));
    await runtime!.runPromise(reaper.runSweepOnce);

    expect(harness.stopSession).not.toHaveBeenCalled();
    const remaining = await runtime!.runPromise(repository.getByThreadId({ threadId }));
    expect(Option.isSome(remaining)).toBe(true);
  });

  it.each(["gemini", "claudeAgent", "codex"] as const)(
    "keeps a quiet %s root while its exact background work, unknown native agent liveness, pending input, or newer owner is present",
    async (provider) => {
      const now = "2026-01-01T00:00:00.000Z";
      const providerInstanceId = ProviderInstanceId.make(`${provider}-reaper`);
      const runtimeId = SubagentRuntimeId.make("be87bfb6-1802-48d4-898a-f0d4fe976a00");
      const replacementId = SubagentRuntimeId.make("71b4bd8e-305d-46d2-b1ce-6f1960147856");
      const liveWork = { runtimeId, taskCount: 1, agentCount: 0 };
      const unconfirmedLiveWork = {
        runtimeId,
        taskCount: 0,
        agentCount: 0,
        unconfirmedAgentIds: ["agent-unknown-1"],
      };
      const truncatedLiveWork = {
        runtimeId,
        taskCount: 0,
        agentCount: 0,
        unconfirmedAgentIdsTruncated: true,
      };
      const live = ThreadId.make("thread-detached");
      const unconfirmed = ThreadId.make("thread-unconfirmed-agent");
      const truncated = ThreadId.make("thread-truncated-agents");
      const pendingApproval = ThreadId.make("thread-pending-approval");
      const pendingQuestion = ThreadId.make("thread-pending-question");
      const replaced = ThreadId.make("thread-replaced");
      const otherAccount = ThreadId.make("thread-other-account");
      const idle = ThreadId.make("thread-idle");
      const readModel = makeReadModel(
        [
          live,
          unconfirmed,
          truncated,
          pendingApproval,
          pendingQuestion,
          replaced,
          otherAccount,
          idle,
        ].map((threadId) => ({
          id: threadId,
          session: {
            threadId,
            status: "ready",
            providerName: provider,
            providerInstanceId:
              threadId === otherAccount
                ? ProviderInstanceId.make(`${provider}-new-account`)
                : providerInstanceId,
            subagentRuntimeId: threadId === replaced ? replacementId : runtimeId,
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
          ...(threadId === live
            ? { liveWork }
            : threadId === unconfirmed
              ? { liveWork: unconfirmedLiveWork }
              : threadId === truncated
                ? { liveWork: truncatedLiveWork }
                : {}),
          hasPendingApprovals: threadId === pendingApproval,
          hasPendingUserInput: threadId === pendingQuestion,
        })),
      );
      const retired = new Set<ThreadId>();
      let nativeIdle = false;
      const method =
        provider === "gemini"
          ? "reapIdleGeminiSession"
          : provider === "claudeAgent"
            ? "reapIdleClaudeSession"
            : "reapIdleCodexSession";
      const harness = await createHarness({
        readModel,
        idleSessionImplementations: {
          [method]: (request: ProviderReapIdleSessionInput) =>
            Effect.sync(() => {
              expect(request.providerInstanceId).toBe(providerInstanceId);
              expect(request.runtimeId).toBe(runtimeId);
              if (!nativeIdle) return false;
              retired.add(request.threadId);
              return true;
            }),
        },
      });
      const repository = await runtime!.runPromise(
        Effect.service(ProviderSessionRuntimeRepository),
      );
      await runtime!.runPromise(
        Effect.forEach(readModel.threads, ({ id }) =>
          repository.upsert({
            threadId: id,
            providerName: provider,
            providerInstanceId,
            adapterKey: provider,
            runtimeMode: "full-access",
            status: "running",
            lastSeenAt: "2026-04-14T00:00:00.000Z",
            resumeCursor: null,
            runtimePayload: { subagentRuntimeId: runtimeId },
          }),
        ),
      );
      const reaper = await runtime!.runPromise(Effect.service(ProviderSessionReaper));

      // The projection can precede newly started native work. A decline leaves
      // the owner available for future sweeps, with no force-stop fallback.
      await runtime!.runPromise(reaper.runSweepOnce);
      expect(retired.size).toBe(0);
      nativeIdle = true;
      await runtime!.runPromise(reaper.runSweepOnce);

      expect(retired).toEqual(new Set([idle]));
      expect(harness.stoppedThreadIds.size).toBe(0);
    },
  );

  it("keeps stale Codex sessions while a thread detail subscriber is attached", async () => {
    const threadId = ThreadId.make("thread-reaper-codex-subscribed");
    const now = "2026-01-01T00:00:00.000Z";
    const harness = await createHarness({
      readModel: makeReadModel([
        {
          id: threadId,
          session: {
            threadId,
            status: "ready",
            providerName: "codex",
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
        },
      ]),
      threadDetailSubscriptionSnapshot: () => ({
        subscriberCount: 1,
        noSubscribersSinceMs: null,
      }),
    });
    const repository = await runtime!.runPromise(Effect.service(ProviderSessionRuntimeRepository));

    await runtime!.runPromise(
      repository.upsert({
        threadId,
        providerName: "codex",
        providerInstanceId: null,
        adapterKey: "codex",
        runtimeMode: "full-access",
        status: "running",
        lastSeenAt: "2026-04-14T00:00:00.000Z",
        resumeCursor: {
          opaque: "resume-codex-subscribed",
        },
        runtimePayload: null,
      }),
    );

    const reaper = await runtime!.runPromise(Effect.service(ProviderSessionReaper));
    await runtime!.runPromise(reaper.runSweepOnce);

    expect(harness.stopSession).not.toHaveBeenCalled();
    const remaining = await runtime!.runPromise(repository.getByThreadId({ threadId }));
    expect(Option.isSome(remaining)).toBe(true);
  });

  it("keeps stale Codex sessions until the no-subscriber window also expires", async () => {
    const threadId = ThreadId.make("thread-reaper-codex-recently-unsubscribed");
    const now = "2026-01-01T00:00:00.000Z";
    const noSubscribersSinceMs = await Effect.runPromise(Clock.currentTimeMillis);
    const harness = await createHarness({
      readModel: makeReadModel([
        {
          id: threadId,
          session: {
            threadId,
            status: "ready",
            providerName: "codex",
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
        },
      ]),
      threadDetailSubscriptionSnapshot: () => ({
        subscriberCount: 0,
        noSubscribersSinceMs,
      }),
    });
    const repository = await runtime!.runPromise(Effect.service(ProviderSessionRuntimeRepository));

    await runtime!.runPromise(
      repository.upsert({
        threadId,
        providerName: "codex",
        providerInstanceId: null,
        adapterKey: "codex",
        runtimeMode: "full-access",
        status: "running",
        lastSeenAt: "2026-04-14T00:00:00.000Z",
        resumeCursor: {
          opaque: "resume-codex-recently-unsubscribed",
        },
        runtimePayload: null,
      }),
    );

    const reaper = await runtime!.runPromise(Effect.service(ProviderSessionReaper));
    await runtime!.runPromise(reaper.runSweepOnce);

    expect(harness.stopSession).not.toHaveBeenCalled();
    const remaining = await runtime!.runPromise(repository.getByThreadId({ threadId }));
    expect(Option.isSome(remaining)).toBe(true);
  });

  it("leaves a stale Codex session alive when the provider cannot check native idleness", async () => {
    const threadId = ThreadId.make("thread-reaper-codex-no-native-check");
    const providerInstanceId = ProviderInstanceId.make("codex-reaper");
    const runtimeId = SubagentRuntimeId.make("be87bfb6-1802-48d4-898a-f0d4fe976a01");
    const now = "2026-01-01T00:00:00.000Z";
    const harness = await createHarness({
      readModel: makeReadModel([
        {
          id: threadId,
          session: {
            threadId,
            status: "ready",
            providerName: "codex",
            providerInstanceId,
            subagentRuntimeId: runtimeId,
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
        },
      ]),
      threadDetailSubscriptionSnapshot: () => ({
        subscriberCount: 0,
        noSubscribersSinceMs: Date.parse("2026-04-14T00:00:00.000Z"),
      }),
    });
    const repository = await runtime!.runPromise(Effect.service(ProviderSessionRuntimeRepository));

    await runtime!.runPromise(
      repository.upsert({
        threadId,
        providerName: "codex",
        providerInstanceId,
        adapterKey: "codex",
        runtimeMode: "full-access",
        status: "running",
        lastSeenAt: "2026-04-14T00:00:00.000Z",
        resumeCursor: {
          opaque: "resume-codex-no-native-check",
        },
        runtimePayload: { subagentRuntimeId: runtimeId },
      }),
    );

    const reaper = await runtime!.runPromise(Effect.service(ProviderSessionReaper));
    await runtime!.runPromise(reaper.runSweepOnce);

    expect(harness.stopSession).not.toHaveBeenCalled();
    const remaining = await runtime!.runPromise(repository.getByThreadId({ threadId }));
    expect(Option.getOrThrow(remaining).status).toBe("running");
  });

  it("reaps Codex sessions after both inactivity and no-subscriber windows expire", async () => {
    const threadId = ThreadId.make("thread-reaper-codex-unload-eligible");
    const providerInstanceId = ProviderInstanceId.make("codex-reaper");
    const runtimeId = SubagentRuntimeId.make("be87bfb6-1802-48d4-898a-f0d4fe976a02");
    const now = "2026-01-01T00:00:00.000Z";
    const reapIdleCodexSession = vi.fn<NonNullable<ProviderServiceShape["reapIdleCodexSession"]>>(
      () => Effect.succeed(true),
    );
    const harness = await createHarness({
      readModel: makeReadModel([
        {
          id: threadId,
          session: {
            threadId,
            status: "ready",
            providerName: "codex",
            providerInstanceId,
            subagentRuntimeId: runtimeId,
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
        },
      ]),
      threadDetailSubscriptionSnapshot: () => ({
        subscriberCount: 0,
        noSubscribersSinceMs: Date.parse("2026-04-14T00:00:00.000Z"),
      }),
      idleSessionImplementations: {
        reapIdleCodexSession,
      },
    });
    const repository = await runtime!.runPromise(Effect.service(ProviderSessionRuntimeRepository));

    await runtime!.runPromise(
      repository.upsert({
        threadId,
        providerName: "codex",
        providerInstanceId,
        adapterKey: "codex",
        runtimeMode: "full-access",
        status: "running",
        lastSeenAt: "2026-04-14T00:00:00.000Z",
        resumeCursor: {
          opaque: "resume-codex-unload-eligible",
        },
        runtimePayload: { subagentRuntimeId: runtimeId },
      }),
    );

    const reaper = await runtime!.runPromise(Effect.service(ProviderSessionReaper));
    await runtime!.runPromise(reaper.runSweepOnce);

    expect(reapIdleCodexSession.mock.calls[0]?.[0]).toEqual({
      threadId,
      providerInstanceId,
      runtimeId,
      attemptId: expect.any(String),
    });
    expect(harness.stopSession).not.toHaveBeenCalled();
  });

  it("does not reap sessions that are still within the inactivity threshold", async () => {
    const threadId = ThreadId.make("thread-reaper-fresh");
    const now = DateTime.formatIso(await Effect.runPromise(DateTime.now));
    const harness = await createHarness({
      readModel: makeReadModel([
        {
          id: threadId,
          session: {
            threadId,
            status: "ready",
            providerName: "codex",
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
        },
      ]),
    });
    const repository = await runtime!.runPromise(Effect.service(ProviderSessionRuntimeRepository));

    await runtime!.runPromise(
      repository.upsert({
        threadId,
        providerName: "codex",
        providerInstanceId: null,
        adapterKey: "codex",
        runtimeMode: "full-access",
        status: "running",
        lastSeenAt: now,
        resumeCursor: {
          opaque: "resume-fresh",
        },
        runtimePayload: null,
      }),
    );

    const reaper = await runtime!.runPromise(Effect.service(ProviderSessionReaper));
    await runtime!.runPromise(reaper.runSweepOnce);

    expect(harness.stopSession).not.toHaveBeenCalled();
    const remaining = await runtime!.runPromise(repository.getByThreadId({ threadId }));
    expect(Option.isSome(remaining)).toBe(true);
  });

  it("skips persisted sessions that are already marked stopped", async () => {
    const threadId = ThreadId.make("thread-reaper-stopped");
    const now = "2026-01-01T00:00:00.000Z";
    const harness = await createHarness({
      readModel: makeReadModel([
        {
          id: threadId,
          session: {
            threadId,
            status: "stopped",
            providerName: "codex",
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
        },
      ]),
    });
    const repository = await runtime!.runPromise(Effect.service(ProviderSessionRuntimeRepository));

    await runtime!.runPromise(
      repository.upsert({
        threadId,
        providerName: "codex",
        providerInstanceId: null,
        adapterKey: "codex",
        runtimeMode: "full-access",
        status: "stopped",
        lastSeenAt: "2026-04-14T00:00:00.000Z",
        resumeCursor: {
          opaque: "resume-stopped",
        },
        runtimePayload: null,
      }),
    );

    const reaper = await runtime!.runPromise(Effect.service(ProviderSessionReaper));
    await runtime!.runPromise(reaper.runSweepOnce);

    expect(harness.stopSession).not.toHaveBeenCalled();
    const remaining = await runtime!.runPromise(repository.getByThreadId({ threadId }));
    expect(Option.isSome(remaining)).toBe(true);
  });

  it("continues reaping other sessions when one stop attempt fails", async () => {
    const failedThreadId = ThreadId.make("thread-reaper-stop-failure");
    const reapedThreadId = ThreadId.make("thread-reaper-stop-success");
    const providerInstanceId = ProviderInstanceId.make("codex-reaper");
    const failedRuntimeId = SubagentRuntimeId.make("be87bfb6-1802-48d4-898a-f0d4fe976a03");
    const reapedRuntimeId = SubagentRuntimeId.make("be87bfb6-1802-48d4-898a-f0d4fe976a04");
    const now = "2026-01-01T00:00:00.000Z";
    const reapIdleCodexSession = vi.fn<NonNullable<ProviderServiceShape["reapIdleCodexSession"]>>(
      (request) =>
        request.threadId === failedThreadId
          ? Effect.fail(
              new ProviderValidationError({
                operation: "ProviderSessionReaper.test",
                issue: "simulated stop failure",
              }),
            )
          : Effect.succeed(true),
    );
    const harness = await createHarness({
      readModel: makeReadModel([
        {
          id: failedThreadId,
          session: {
            threadId: failedThreadId,
            status: "ready",
            providerName: "codex",
            providerInstanceId,
            subagentRuntimeId: failedRuntimeId,
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
        },
        {
          id: reapedThreadId,
          session: {
            threadId: reapedThreadId,
            status: "ready",
            providerName: "codex",
            providerInstanceId,
            subagentRuntimeId: reapedRuntimeId,
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
        },
      ]),
      idleSessionImplementations: {
        reapIdleCodexSession,
      },
    });
    const repository = await runtime!.runPromise(Effect.service(ProviderSessionRuntimeRepository));

    await runtime!.runPromise(
      repository.upsert({
        threadId: failedThreadId,
        providerName: "codex",
        providerInstanceId,
        adapterKey: "codex",
        runtimeMode: "full-access",
        status: "running",
        lastSeenAt: "2026-04-14T00:00:00.000Z",
        resumeCursor: {
          opaque: "resume-failure",
        },
        runtimePayload: { subagentRuntimeId: failedRuntimeId },
      }),
    );
    await runtime!.runPromise(
      repository.upsert({
        threadId: reapedThreadId,
        providerName: "codex",
        providerInstanceId,
        adapterKey: "codex",
        runtimeMode: "full-access",
        status: "running",
        lastSeenAt: "2026-04-14T00:01:00.000Z",
        resumeCursor: {
          opaque: "resume-success",
        },
        runtimePayload: { subagentRuntimeId: reapedRuntimeId },
      }),
    );

    const reaper = await runtime!.runPromise(Effect.service(ProviderSessionReaper));
    await runtime!.runPromise(reaper.runSweepOnce);

    expect(reapIdleCodexSession.mock.calls.map(([request]) => request.threadId)).toEqual([
      failedThreadId,
      reapedThreadId,
    ]);
    expect(harness.stopSession).not.toHaveBeenCalled();
  });

  it("continues reaping other sessions when one stop attempt defects", async () => {
    const defectThreadId = ThreadId.make("thread-reaper-stop-defect");
    const reapedThreadId = ThreadId.make("thread-reaper-stop-after-defect");
    const providerInstanceId = ProviderInstanceId.make("codex-reaper");
    const defectRuntimeId = SubagentRuntimeId.make("be87bfb6-1802-48d4-898a-f0d4fe976a05");
    const reapedRuntimeId = SubagentRuntimeId.make("be87bfb6-1802-48d4-898a-f0d4fe976a06");
    const now = "2026-01-01T00:00:00.000Z";
    const reapIdleCodexSession = vi.fn<NonNullable<ProviderServiceShape["reapIdleCodexSession"]>>(
      (request) =>
        request.threadId === defectThreadId
          ? Effect.die(new Error("simulated stop defect"))
          : Effect.succeed(true),
    );
    const harness = await createHarness({
      readModel: makeReadModel([
        {
          id: defectThreadId,
          session: {
            threadId: defectThreadId,
            status: "ready",
            providerName: "codex",
            providerInstanceId,
            subagentRuntimeId: defectRuntimeId,
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
        },
        {
          id: reapedThreadId,
          session: {
            threadId: reapedThreadId,
            status: "ready",
            providerName: "codex",
            providerInstanceId,
            subagentRuntimeId: reapedRuntimeId,
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
        },
      ]),
      idleSessionImplementations: {
        reapIdleCodexSession,
      },
    });
    const repository = await runtime!.runPromise(Effect.service(ProviderSessionRuntimeRepository));

    await runtime!.runPromise(
      repository.upsert({
        threadId: defectThreadId,
        providerName: "codex",
        providerInstanceId,
        adapterKey: "codex",
        runtimeMode: "full-access",
        status: "running",
        lastSeenAt: "2026-04-14T00:00:00.000Z",
        resumeCursor: {
          opaque: "resume-defect",
        },
        runtimePayload: { subagentRuntimeId: defectRuntimeId },
      }),
    );
    await runtime!.runPromise(
      repository.upsert({
        threadId: reapedThreadId,
        providerName: "codex",
        providerInstanceId,
        adapterKey: "codex",
        runtimeMode: "full-access",
        status: "running",
        lastSeenAt: "2026-04-14T00:01:00.000Z",
        resumeCursor: {
          opaque: "resume-after-defect",
        },
        runtimePayload: { subagentRuntimeId: reapedRuntimeId },
      }),
    );

    const reaper = await runtime!.runPromise(Effect.service(ProviderSessionReaper));
    await runtime!.runPromise(reaper.runSweepOnce);

    expect(reapIdleCodexSession.mock.calls.map(([request]) => request.threadId)).toEqual([
      defectThreadId,
      reapedThreadId,
    ]);
    expect(harness.stopSession).not.toHaveBeenCalled();
  });

  it("aborts Codex idle reap if the user reopens the chat before the locked reap begins", async () => {
    const threadId = ThreadId.make("thread-reaper-codex-reopen-before-lock");
    const providerInstanceId = ProviderInstanceId.make("codex-reaper");
    const runtimeId = SubagentRuntimeId.make("be87bfb6-1802-48d4-898a-f0d4fe976a07");
    const now = "2026-01-01T00:00:00.000Z";
    const reapIdleCodexSession = vi.fn<NonNullable<ProviderServiceShape["reapIdleCodexSession"]>>(
      () => Effect.succeed(true),
    );
    let registryRef: ThreadDetailSubscriptionRegistry["Service"] | undefined;
    await createHarness({
      inactivityThresholdMs: 1,
      useRealSubscriptionRegistry: true,
      readModel: makeReadModel([
        {
          id: threadId,
          session: {
            threadId,
            status: "ready",
            providerName: "codex",
            providerInstanceId,
            subagentRuntimeId: runtimeId,
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
        },
      ]),
      onGetThreadShellById: (requestedThreadId, callIndex) =>
        callIndex === 1 && requestedThreadId === threadId && registryRef
          ? registryRef.retain(requestedThreadId)
          : Effect.void,
      idleSessionImplementations: {
        reapIdleCodexSession,
      },
    });
    registryRef = await runtime!.runPromise(Effect.service(ThreadDetailSubscriptionRegistry));
    const repository = await runtime!.runPromise(Effect.service(ProviderSessionRuntimeRepository));
    await runtime!.runPromise(
      repository.upsert({
        threadId,
        providerName: "codex",
        providerInstanceId,
        adapterKey: "codex",
        runtimeMode: "full-access",
        status: "running",
        lastSeenAt: "2026-04-14T00:00:00.000Z",
        resumeCursor: { opaque: "resume-codex-reopen" },
        runtimePayload: { subagentRuntimeId: runtimeId },
      }),
    );

    // Let the 1ms inactivity/no-subscriber window elapse before sweeping.
    await runtime!.runPromise(Effect.sleep("15 millis"));

    const reaper = await runtime!.runPromise(Effect.service(ProviderSessionReaper));
    await runtime!.runPromise(reaper.runSweepOnce);

    expect(reapIdleCodexSession).not.toHaveBeenCalled();
  });

  it("serializes a concurrent chat reopen behind an in-flight locked Codex idle reap", async () => {
    const threadId = ThreadId.make("thread-reaper-codex-reopen-during-reap");
    const providerInstanceId = ProviderInstanceId.make("codex-reaper");
    const runtimeId = SubagentRuntimeId.make("be87bfb6-1802-48d4-898a-f0d4fe976a08");
    const now = "2026-01-01T00:00:00.000Z";
    const events: string[] = [];
    const reapEntered = Deferred.makeUnsafe<void>();
    const releaseReap = Deferred.makeUnsafe<void>();
    const reapIdleCodexSession = vi.fn<NonNullable<ProviderServiceShape["reapIdleCodexSession"]>>(
      () =>
        Effect.gen(function* () {
          events.push("reap-started");
          yield* Deferred.succeed(reapEntered, undefined);
          yield* Deferred.await(releaseReap);
          events.push("reap-finished");
          return true;
        }),
    );
    await createHarness({
      inactivityThresholdMs: 1,
      useRealSubscriptionRegistry: true,
      readModel: makeReadModel([
        {
          id: threadId,
          session: {
            threadId,
            status: "ready",
            providerName: "codex",
            providerInstanceId,
            subagentRuntimeId: runtimeId,
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
        },
      ]),
      idleSessionImplementations: {
        reapIdleCodexSession,
      },
    });
    const registry = await runtime!.runPromise(Effect.service(ThreadDetailSubscriptionRegistry));
    const repository = await runtime!.runPromise(Effect.service(ProviderSessionRuntimeRepository));
    await runtime!.runPromise(
      repository.upsert({
        threadId,
        providerName: "codex",
        providerInstanceId,
        adapterKey: "codex",
        runtimeMode: "full-access",
        status: "running",
        lastSeenAt: "2026-04-14T00:00:00.000Z",
        resumeCursor: { opaque: "resume-codex-in-flight" },
        runtimePayload: { subagentRuntimeId: runtimeId },
      }),
    );

    await runtime!.runPromise(Effect.sleep("15 millis"));

    const reaper = await runtime!.runPromise(Effect.service(ProviderSessionReaper));
    await runtime!.runPromise(
      Effect.gen(function* () {
        const sweepFiber = yield* Effect.forkChild(reaper.runSweepOnce);
        yield* Deferred.await(reapEntered);

        const retainFiber = yield* Effect.forkChild(
          registry.retain(threadId).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                events.push("retained");
              }),
            ),
          ),
        );

        // Yield while reap holds the per-thread subscription lock; retain must wait.
        yield* Effect.sleep("20 millis");
        expect(events).toEqual(["reap-started"]);

        yield* Deferred.succeed(releaseReap, undefined);
        yield* Fiber.join(sweepFiber);
        yield* Fiber.join(retainFiber);
      }),
    );

    expect(events).toEqual(["reap-started", "reap-finished", "retained"]);
    expect(reapIdleCodexSession).toHaveBeenCalledTimes(1);
    const snapshot = await runtime!.runPromise(registry.snapshot(threadId));
    expect(snapshot.subscriberCount).toBe(1);
  });

  it("records a timed-out Codex reap attempt so reopen surfaces it for daemon fencing and cleans up uncommitted leases", async () => {
    const threadId = ThreadId.make("thread-reaper-codex-timeout-fence");
    const missingThreadId = ThreadId.make("thread-reaper-missing-chat");
    const providerInstanceId = ProviderInstanceId.make("codex-reaper");
    const runtimeId = SubagentRuntimeId.make("be87bfb6-1802-48d4-898a-f0d4fe976a09");
    const now = "2026-01-01T00:00:00.000Z";
    const capturedAttemptIds: string[] = [];
    const fencedAttemptIds: string[] = [];

    await createHarness({
      inactivityThresholdMs: 1,
      useRealSubscriptionRegistry: true,
      readModel: makeReadModel([
        {
          id: threadId,
          session: {
            threadId,
            status: "ready",
            providerName: "codex",
            providerInstanceId,
            subagentRuntimeId: runtimeId,
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
        },
      ]),
      idleSessionImplementations: {
        reapIdleCodexSession: (request) => {
          if (request.attemptId) {
            capturedAttemptIds.push(request.attemptId);
          }
          return Effect.fail(
            new ProviderAdapterRequestError({
              provider: "provider-daemon",
              method: "reapIdleCodexSession",
              detail: "simulated provider daemon timeout",
            }),
          );
        },
        fenceIdleCodexReap: (request) =>
          Effect.sync(() => {
            fencedAttemptIds.push(request.attemptId);
          }),
      },
    });
    const registry = await runtime!.runPromise(Effect.service(ThreadDetailSubscriptionRegistry));
    const repository = await runtime!.runPromise(Effect.service(ProviderSessionRuntimeRepository));
    await runtime!.runPromise(
      repository.upsert({
        threadId,
        providerName: "codex",
        providerInstanceId,
        adapterKey: "codex",
        runtimeMode: "full-access",
        status: "running",
        lastSeenAt: "2026-04-14T00:00:00.000Z",
        resumeCursor: { opaque: "resume-codex-timeout" },
        runtimePayload: { subagentRuntimeId: runtimeId },
      }),
    );

    const baselineMissingSnapshot = await runtime!.runPromise(registry.snapshot(missingThreadId));
    await runtime!.runPromise(Effect.sleep("15 millis"));

    // Uncommitted acquire/release for a missing chat must not retain a new entry.
    const failedLease = await runtime!.runPromise(registry.acquire!(missingThreadId));
    expect((await runtime!.runPromise(registry.snapshot(missingThreadId))).subscriberCount).toBe(1);
    await runtime!.runPromise(failedLease.release);
    expect(await runtime!.runPromise(registry.snapshot(missingThreadId))).toEqual(
      baselineMissingSnapshot,
    );

    // A timed-out Codex reap records its attemptId before releasing the lock.
    const reaper = await runtime!.runPromise(Effect.service(ProviderSessionReaper));
    await runtime!.runPromise(reaper.runSweepOnce);
    expect(capturedAttemptIds).toHaveLength(1);

    // Reopening via acquire surfaces the uncertain attemptId for daemon fencing.
    const reopenLease = await runtime!.runPromise(registry.acquire!(threadId));
    expect(reopenLease.uncertainReapAttemptIds).toEqual(capturedAttemptIds);
    await runtime!.runPromise(
      registry.clearUncertainReapAttempt!(threadId, capturedAttemptIds[0]!),
    );
    await runtime!.runPromise(reopenLease.commit);
    await runtime!.runPromise(reopenLease.release);
    expect(await runtime!.runPromise(registry.getUncertainReapAttempts!(threadId))).toEqual([]);
    expect(fencedAttemptIds).toEqual([]);
  });

  it("does not record definite pre-execution refusals (such as an older daemon) as uncertain reap attempts", async () => {
    expect(
      isDefinitePreExecutionReapRefusal(
        Cause.fail(
          new ProviderValidationError({
            operation: "ProviderService.reapIdleCodexSession",
            issue: "invalid input",
          }),
        ),
      ),
    ).toBe(true);
    expect(
      isDefinitePreExecutionReapRefusal(
        Cause.fail(new ProviderSessionNotFoundError({ threadId: "t-missing" })),
      ),
    ).toBe(true);
    expect(
      isDefinitePreExecutionReapRefusal(
        Cause.fail(
          new ProviderAdapterRequestError({
            provider: "provider-daemon",
            method: "reapIdleCodexSession",
            detail: "ProviderValidationError: Provider request is unavailable or invalid.",
            remoteErrorTag: "ProviderValidationError",
          }),
        ),
      ),
    ).toBe(true);
    expect(
      isDefinitePreExecutionReapRefusal(
        Cause.fail(
          new ProviderAdapterRequestError({
            provider: "provider-daemon",
            method: "reapIdleCodexSession",
            detail: "HTTP 400",
            cause: new ProviderDaemonHttpStatusError(400),
          }),
        ),
      ),
    ).toBe(true);
    expect(
      isDefinitePreExecutionReapRefusal(
        Cause.fail(
          new ProviderAdapterRequestError({
            provider: "provider-daemon",
            method: "reapIdleCodexSession",
            detail: "HTTP 503",
            cause: new ProviderDaemonHttpStatusError(503),
          }),
        ),
      ),
    ).toBe(false);
    expect(
      isDefinitePreExecutionReapRefusal(
        Cause.fail(
          new ProviderSessionDirectoryPersistenceError({
            operation: "directory.upsert",
            detail: "sqlite busy",
          }),
        ),
      ),
    ).toBe(false);
    expect(isDefinitePreExecutionReapRefusal(Cause.die(new Error("boom")))).toBe(false);
    expect(isDefinitePreExecutionReapRefusal(Cause.interrupt(1))).toBe(false);

    const threadId = ThreadId.make("thread-reaper-codex-legacy-daemon");
    const providerInstanceId = ProviderInstanceId.make("codex-reaper");
    const runtimeId = SubagentRuntimeId.make("be87bfb6-1802-48d4-898a-f0d4fe976a10");
    const now = "2026-01-01T00:00:00.000Z";
    const fenceIdleCodexReap = vi.fn<NonNullable<ProviderServiceShape["fenceIdleCodexReap"]>>(() =>
      Effect.fail(
        new ProviderAdapterRequestError({
          provider: "provider-daemon",
          method: "fenceIdleCodexReap",
          detail: "ProviderValidationError: Provider request is unavailable or invalid.",
          remoteErrorTag: "ProviderValidationError",
        }),
      ),
    );
    const reapIdleCodexSession = vi.fn<NonNullable<ProviderServiceShape["reapIdleCodexSession"]>>(
      () =>
        Effect.fail(
          new ProviderAdapterRequestError({
            provider: "provider-daemon",
            method: "reapIdleCodexSession",
            detail: "ProviderValidationError: Provider request is unavailable or invalid.",
            remoteErrorTag: "ProviderValidationError",
          }),
        ),
    );

    await createHarness({
      inactivityThresholdMs: 1,
      useRealSubscriptionRegistry: true,
      readModel: makeReadModel([
        {
          id: threadId,
          session: {
            threadId,
            status: "ready",
            providerName: "codex",
            providerInstanceId,
            subagentRuntimeId: runtimeId,
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
        },
      ]),
      idleSessionImplementations: {
        reapIdleCodexSession,
        fenceIdleCodexReap,
      },
    });

    const registry = await runtime!.runPromise(Effect.service(ThreadDetailSubscriptionRegistry));
    const repository = await runtime!.runPromise(Effect.service(ProviderSessionRuntimeRepository));
    await runtime!.runPromise(
      repository.upsert({
        threadId,
        providerName: "codex",
        providerInstanceId,
        adapterKey: "codex",
        runtimeMode: "full-access",
        status: "running",
        lastSeenAt: "2026-04-14T00:00:00.000Z",
        resumeCursor: { opaque: "resume-codex-legacy" },
        runtimePayload: { subagentRuntimeId: runtimeId },
      }),
    );

    await runtime!.runPromise(Effect.sleep("15 millis"));

    const reaper = await runtime!.runPromise(Effect.service(ProviderSessionReaper));
    await runtime!.runPromise(reaper.runSweepOnce);
    expect(reapIdleCodexSession).toHaveBeenCalledTimes(1);
    expect(await runtime!.runPromise(registry.getUncertainReapAttempts!(threadId))).toEqual([]);

    // A second sweep proceeds directly without getting wedged on fenceIdleCodexReap.
    await runtime!.runPromise(reaper.runSweepOnce);
    expect(reapIdleCodexSession).toHaveBeenCalledTimes(2);
    expect(fenceIdleCodexReap).not.toHaveBeenCalled();

    // If a stale uncertain attempt was recorded and fencing hits a definite
    // pre-execution refusal, clear it so future reopens and sweeps recover.
    await runtime!.runPromise(registry.recordUncertainReapAttempt!(threadId, "stale-attempt-1"));
    await runtime!.runPromise(reaper.runSweepOnce);
    expect(fenceIdleCodexReap).toHaveBeenCalledTimes(1);
    expect(await runtime!.runPromise(registry.getUncertainReapAttempts!(threadId))).toEqual([]);
  });

  it("preserves prior noSubscribersSinceMs across overlapping uncommitted acquires on an existing thread", async () => {
    const threadId = ThreadId.make("thread-reaper-overlapping-uncommitted-acquires");
    await createHarness({
      inactivityThresholdMs: 1,
      useRealSubscriptionRegistry: true,
      readModel: makeReadModel([]),
    });
    const registry = await runtime!.runPromise(Effect.service(ThreadDetailSubscriptionRegistry));

    // Establish committed history with a known noSubscribersSinceMs timestamp.
    const initial = await runtime!.runPromise(registry.acquire!(threadId));
    await runtime!.runPromise(initial.commit);
    await runtime!.runPromise(initial.release);
    const baseline = await runtime!.runPromise(registry.snapshot(threadId));
    expect(baseline.subscriberCount).toBe(0);
    expect(baseline.noSubscribersSinceMs).not.toBeNull();

    await runtime!.runPromise(Effect.sleep("20 millis"));

    // Two overlapping tentative acquires that both fail before committing must
    // restore the original noSubscribersSinceMs rather than resetting the clock.
    const leaseA = await runtime!.runPromise(registry.acquire!(threadId));
    const leaseB = await runtime!.runPromise(registry.acquire!(threadId));
    expect((await runtime!.runPromise(registry.snapshot(threadId))).subscriberCount).toBe(2);

    await runtime!.runPromise(leaseA.release);
    expect((await runtime!.runPromise(registry.snapshot(threadId))).subscriberCount).toBe(1);

    await runtime!.runPromise(Effect.sleep("10 millis"));
    await runtime!.runPromise(leaseB.release);
    const afterFailedOverlaps = await runtime!.runPromise(registry.snapshot(threadId));
    expect(afterFailedOverlaps).toEqual(baseline);

    // Once an overlapping acquire commits, releasing all leases records a fresh timestamp.
    const leaseC = await runtime!.runPromise(registry.acquire!(threadId));
    const leaseD = await runtime!.runPromise(registry.acquire!(threadId));
    await runtime!.runPromise(leaseC.commit);
    await runtime!.runPromise(leaseC.release);
    await runtime!.runPromise(leaseD.release);
    const afterCommit = await runtime!.runPromise(registry.snapshot(threadId));
    expect(afterCommit.subscriberCount).toBe(0);
    expect(afterCommit.noSubscribersSinceMs).toBeGreaterThan(baseline.noSubscribersSinceMs!);
  });
});
