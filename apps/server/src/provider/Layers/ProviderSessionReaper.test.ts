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
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { afterEach, describe, expect, it, vi } from "vitest";

import { OrchestrationProjectionSnapshotQueryLive } from "../../orchestration/Layers/ProjectionSnapshotQuery.ts";
import { ThreadDetailSubscriptionRegistryLive } from "../../orchestration/Layers/ThreadDetailSubscriptionRegistry.ts";
import { RepositoryIdentityResolver } from "../../project/Services/RepositoryIdentityResolver.ts";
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
import { ProviderDaemonRpcResponseError } from "../../providerDaemon/RemoteProviderService.ts";
import { ProviderSessionReaper } from "../Services/ProviderSessionReaper.ts";
import { ProviderService, type ProviderServiceShape } from "../Services/ProviderService.ts";
import { ProviderSessionDirectoryLive } from "./ProviderSessionDirectory.ts";
import {
  fenceUncertainCodexReapAttemptsForReopen,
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
    readonly archivedAt?: string | null;
    readonly deletedAt?: string | null;
    readonly liveWork?: OrchestrationLiveWork;
    readonly hasPendingApprovals?: boolean;
    readonly hasPendingUserInput?: boolean;
    readonly session: {
      readonly threadId: ThreadId;
      readonly status: "starting" | "running" | "ready" | "interrupted" | "stopped" | "error";
      readonly providerName: "codex" | "claudeAgent" | "gemini" | "opencode" | "grok";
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
      archivedAt: thread.archivedAt ?? null,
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
      deletedAt: thread.deletedAt ?? null,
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
    readonly overflowInactivityThresholdMs?: number;
    readonly maxWarmIdleSessions?: number;
    readonly listSessions?: ProviderServiceShape["listSessions"];
    readonly useRealSubscriptionRegistry?: boolean;
    readonly sqlLayer?: Layer.Layer<SqlClient.SqlClient>;
    readonly onGetThreadShellById?: (threadId: ThreadId, callIndex: number) => Effect.Effect<void>;
    readonly getThreadShellForIdleReap?: (
      threadId: ThreadId,
    ) => Effect.Effect<Option.Option<ReturnType<typeof makeReadModel>["threads"][number]>>;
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
      | "reapIdleSession"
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
      listSessions: input.listSessions ?? (() => Effect.succeed([])),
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

    const sqlLayer = input.sqlLayer ?? SqlitePersistenceTest;
    const threadDetailSubscriptionRegistryLayer = input.useRealSubscriptionRegistry
      ? ThreadDetailSubscriptionRegistryLive.pipe(Layer.provide(sqlLayer))
      : Layer.succeed(ThreadDetailSubscriptionRegistry, threadDetailSubscriptionRegistry);
    let threadShellReadCount = 0;

    const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
      Layer.provide(sqlLayer),
    );
    const providerSessionDirectoryLayer = ProviderSessionDirectoryLive.pipe(
      Layer.provide(runtimeRepositoryLayer),
    );
    const layer = makeProviderSessionReaperLive({
      inactivityThresholdMs: input.inactivityThresholdMs ?? 1_000,
      ...(input.overflowInactivityThresholdMs !== undefined
        ? { overflowInactivityThresholdMs: input.overflowInactivityThresholdMs }
        : {}),
      ...(input.maxWarmIdleSessions !== undefined
        ? { maxWarmIdleSessions: input.maxWarmIdleSessions }
        : {}),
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
          ...(input.getThreadShellForIdleReap
            ? { getThreadShellForIdleReap: input.getThreadShellForIdleReap }
            : {}),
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
      reapId: expect.any(String),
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

  it("does not hold the subscription lock across an in-flight Codex idle reap RPC so reopen immediately surfaces reapId for daemon fencing", async () => {
    const threadId = ThreadId.make("thread-reaper-codex-reopen-during-reap");
    const providerInstanceId = ProviderInstanceId.make("codex-reaper");
    const runtimeId = SubagentRuntimeId.make("be87bfb6-1802-48d4-898a-f0d4fe976a08");
    const now = "2026-01-01T00:00:00.000Z";
    const reapEntered = Deferred.makeUnsafe<void>();
    const releaseReap = Deferred.makeUnsafe<void>();
    let observedReapId: string | undefined;
    const reapIdleCodexSession = vi.fn<NonNullable<ProviderServiceShape["reapIdleCodexSession"]>>(
      (input) =>
        Effect.gen(function* () {
          observedReapId = input.reapId;
          yield* Deferred.succeed(reapEntered, undefined);
          yield* Deferred.await(releaseReap);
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
        expect(observedReapId).toBeDefined();

        // Reopening while the reap RPC is still in flight/stalled must NOT wait
        // on the per-thread subscription lock; it immediately observes the
        // write-ahead reapId so it can run the bounded daemon fence right away.
        const lease = yield* registry.acquire!(threadId);
        expect(lease.uncertainReapAttemptIds).toEqual([observedReapId]);
        yield* lease.commit;

        yield* Deferred.succeed(releaseReap, undefined);
        yield* Fiber.join(sweepFiber);
      }),
    );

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
          if (request.reapId) {
            capturedAttemptIds.push(request.reapId);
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
            fencedAttemptIds.push(request.reapId);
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
    const legacyFenceDecodeError = new ProviderDaemonRpcResponseError(
      "ProviderValidationError",
      "ProviderValidationError: Provider request is unavailable or invalid.",
    );
    const fenceIdleCodexReap = vi.fn<NonNullable<ProviderServiceShape["fenceIdleCodexReap"]>>(() =>
      Effect.fail(
        new ProviderAdapterRequestError({
          provider: "provider-daemon",
          method: "fenceIdleCodexReap",
          detail: legacyFenceDecodeError.message,
          remoteErrorTag: "ProviderValidationError",
          cause: legacyFenceDecodeError,
        }),
      ),
    );
    const reapIdleCodexSession = vi.fn<NonNullable<ProviderServiceShape["reapIdleCodexSession"]>>(
      () =>
        Effect.fail(
          new ProviderAdapterRequestError({
            provider: "provider-daemon",
            method: "reapIdleCodexSession",
            detail: legacyFenceDecodeError.message,
            remoteErrorTag: "ProviderValidationError",
            cause: legacyFenceDecodeError,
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

    // A refusal for a later fence says nothing about the earlier reap.
    await runtime!.runPromise(registry.recordUncertainReapAttempt!(threadId, "stale-attempt-1"));
    await runtime!.runPromise(reaper.runSweepOnce);
    expect(fenceIdleCodexReap).toHaveBeenCalledTimes(1);
    expect(reapIdleCodexSession).toHaveBeenCalledTimes(2);
    expect(await runtime!.runPromise(registry.getUncertainReapAttempts!(threadId))).toEqual([
      "stale-attempt-1",
    ]);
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

  it("turn admission sees a reap recorded by a concurrent reservation", async () => {
    const threadId = ThreadId.make("thread-concurrent-reap-reservation");
    await createHarness({
      inactivityThresholdMs: 1,
      useRealSubscriptionRegistry: true,
      readModel: makeReadModel([]),
    });
    const registry = await runtime!.runPromise(Effect.service(ThreadDetailSubscriptionRegistry));

    await runtime!.runPromise(
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const reapId = "concurrent-reap";
        const reservation = yield* registry.runWhileUnsubscribed!(threadId, () =>
          Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.andThen(registry.recordUncertainReapAttempt!(threadId, reapId)),
          ),
        ).pipe(Effect.forkChild);
        yield* Deferred.await(entered);

        let observed = false;
        const turnRead = yield* registry.getUncertainReapAttempts!(threadId).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              observed = true;
            }),
          ),
          Effect.forkChild({ startImmediately: true }),
        );
        expect(observed).toBe(false);
        yield* Deferred.succeed(release, undefined);
        expect(yield* Fiber.join(reservation)).toEqual(Option.some(true));
        expect(yield* Fiber.join(turnRead)).toEqual([reapId]);
      }),
    );
  });

  it("joins a delayed reap before native work and retains its id on an ambiguous refusal", async () => {
    const threadId = ThreadId.make("thread-reaper-delayed-fence-reopen-live");
    const providerInstanceId = ProviderInstanceId.make("codex-reaper");
    const runtimeId = SubagentRuntimeId.make("be87bfb6-1802-48d4-898a-f0d4fe976a11");
    const now = "2026-01-01T00:00:00.000Z";

    // Simulate daemon state: session starts live, delayed reap is held in flight
    // after the caller's HTTP reply is lost, and fence is delayed before it
    // reaches the daemon.
    let sessionAlive = true;
    const daemonFencedReapIds = new Set<string>();
    const pendingDelayedReapInputs: ProviderReapIdleSessionInput[] = [];
    const fenceEntered = Deferred.makeUnsafe<void>();
    const releaseDelayedFence = Deferred.makeUnsafe<void>();

    const executeDaemonReap = (input: ProviderReapIdleSessionInput): boolean => {
      if (input.reapId !== undefined && daemonFencedReapIds.has(input.reapId)) {
        return false;
      }
      sessionAlive = false;
      return true;
    };

    const fenceIdleCodexReap = vi.fn<NonNullable<ProviderServiceShape["fenceIdleCodexReap"]>>(
      (input) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(fenceEntered, undefined);
          // Delay longer than any short UI timeout to prove reopen awaits the
          // fence acknowledgement rather than cancelling it prematurely.
          yield* Deferred.await(releaseDelayedFence);
          daemonFencedReapIds.add(input.reapId);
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
        reapIdleCodexSession: (input) => {
          pendingDelayedReapInputs.push(input);
          return Effect.fail(
            new ProviderAdapterRequestError({
              provider: "provider-daemon",
              method: "reapIdleCodexSession",
              detail: "socket closed before reply",
            }),
          );
        },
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
        resumeCursor: { opaque: "resume-delayed-fence" },
        runtimePayload: { subagentRuntimeId: runtimeId },
      }),
    );

    await runtime!.runPromise(Effect.sleep("15 millis"));

    // 1. Reaper runs and loses the reap reply; reapId is recorded as uncertain.
    const reaper = await runtime!.runPromise(Effect.service(ProviderSessionReaper));
    await runtime!.runPromise(reaper.runSweepOnce);
    expect(pendingDelayedReapInputs).toHaveLength(1);
    const lostReapInput = pendingDelayedReapInputs[0]!;
    expect(lostReapInput.reapId).toBeDefined();
    expect(await runtime!.runPromise(registry.getUncertainReapAttempts!(threadId))).toEqual([
      lostReapInput.reapId,
    ]);

    // 2. User reopens the chat; reopen acquires lease and invokes daemon fence.
    let reopenCompleted = false;
    await runtime!.runPromise(
      Effect.gen(function* () {
        const lease = yield* registry.acquire!(threadId);
        expect(lease.uncertainReapAttemptIds).toEqual([lostReapInput.reapId]);

        const reopenFenceFiber = yield* fenceUncertainCodexReapAttemptsForReopen({
          threadId,
          reapIds: lease.uncertainReapAttemptIds,
          fenceIdleCodexReap,
          clearUncertainReapAttempt: registry.clearUncertainReapAttempt,
        }).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              reopenCompleted = true;
            }),
          ),
          Effect.forkChild,
        );

        yield* Deferred.await(fenceEntered);
        yield* Effect.sleep("25 millis");
        // Reopen must still be awaiting the delayed fence rather than opening early.
        expect(reopenCompleted).toBe(false);
        expect(yield* registry.getUncertainReapAttempts!(threadId)).toEqual([lostReapInput.reapId]);

        // Release delayed fence -> daemon fences reapId -> reopen finishes and clears reapId.
        yield* Deferred.succeed(releaseDelayedFence, undefined);
        yield* Fiber.join(reopenFenceFiber);
        expect(reopenCompleted).toBe(true);
        expect(yield* registry.getUncertainReapAttempts!(threadId)).toEqual([]);

        // 3. The delayed reap finally arrives at the daemon; it must be rejected
        //    so the reopened Codex session stays live.
        expect(executeDaemonReap(lostReapInput)).toBe(false);
        expect(sessionAlive).toBe(true);

        yield* lease.commit;
        yield* lease.release;
      }),
    );

    // An older daemon can support reaps and reject a newer fence request.
    const decodeRefusal = new ProviderAdapterRequestError({
      provider: "provider-daemon",
      method: "fenceIdleCodexReap",
      detail: "ProviderValidationError: Provider request is unavailable or invalid.",
      remoteErrorTag: "ProviderValidationError",
      cause: new ProviderDaemonRpcResponseError(
        "ProviderValidationError",
        "ProviderValidationError: Provider request is unavailable or invalid.",
      ),
    });

    await runtime!.runPromise(registry.recordUncertainReapAttempt!(threadId, "unsettled-reap-99"));
    const refusalExit = await runtime!.runPromise(
      fenceUncertainCodexReapAttemptsForReopen({
        threadId,
        reapIds: ["unsettled-reap-99"],
        fenceIdleCodexReap: () => Effect.fail(decodeRefusal),
        clearUncertainReapAttempt: registry.clearUncertainReapAttempt,
      }).pipe(Effect.exit),
    );
    expect(Exit.isFailure(refusalExit)).toBe(true);
    expect(await runtime!.runPromise(registry.getUncertainReapAttempts!(threadId))).toEqual([
      "unsettled-reap-99",
    ]);
  });

  it("persists pending idle Codex reaps write-ahead in SQLite so a replacement backend fences an outstanding reap across restart", async () => {
    const threadId = ThreadId.make("thread-codex-backend-restart");
    const instanceId = ProviderInstanceId.make("codex_default");
    const runtimeId = SubagentRuntimeId.make("33333333-3333-4333-8333-333333333333");
    const now = "2026-01-01T00:00:00.000Z";
    const readModel = makeReadModel([
      {
        id: threadId,
        session: {
          threadId,
          status: "ready",
          providerName: "codex",
          providerInstanceId: instanceId,
          subagentRuntimeId: runtimeId,
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
      },
    ]);

    let sessionAlive = true;
    const fencedReapIds = new Set<string>();
    const inFlightReaps: ProviderReapIdleSessionInput[] = [];
    const executeDaemonReap = (input: ProviderReapIdleSessionInput): boolean => {
      if (input.reapId !== undefined && fencedReapIds.has(input.reapId)) {
        return false;
      }
      if (!sessionAlive) {
        return false;
      }
      sessionAlive = false;
      return true;
    };

    // Keep one shared SQLite connection alive across backend #1 shutdown and
    // backend #2 startup to simulate a real backend restart against state.sqlite.
    const sharedSqlRuntime = ManagedRuntime.make(SqlitePersistenceTest);
    try {
      const sharedSql = await sharedSqlRuntime.runPromise(Effect.service(SqlClient.SqlClient));
      const sharedSqlLayer = Layer.succeed(SqlClient.SqlClient, sharedSql);

      // Backend #1 starts an idle reap that loses its reply / stays in flight
      // when backend #1 terminates.
      await createHarness({
        readModel,
        inactivityThresholdMs: 1,
        useRealSubscriptionRegistry: true,
        sqlLayer: sharedSqlLayer,
        idleSessionImplementations: {
          reapIdleCodexSession: (input) => {
            inFlightReaps.push(input);
            return Effect.fail(
              new ProviderAdapterRequestError({
                provider: "provider-daemon",
                method: "reapIdleCodexSession",
                detail: "backend restarted before reap reply arrived",
              }),
            );
          },
          fenceIdleCodexReap: (input) =>
            Effect.sync(() => {
              fencedReapIds.add(input.reapId);
            }),
        },
      });
      const repository = await runtime!.runPromise(
        Effect.service(ProviderSessionRuntimeRepository),
      );
      await runtime!.runPromise(
        repository.upsert({
          threadId,
          providerName: "codex",
          providerInstanceId: instanceId,
          adapterKey: "codex",
          runtimeMode: "full-access",
          status: "running",
          lastSeenAt: "2026-04-14T00:00:00.000Z",
          resumeCursor: { opaque: "resume-backend-restart" },
          runtimePayload: { subagentRuntimeId: runtimeId },
        }),
      );
      await runtime!.runPromise(Effect.sleep("15 millis"));
      const backend1Reaper = await runtime!.runPromise(Effect.service(ProviderSessionReaper));
      await runtime!.runPromise(backend1Reaper.runSweepOnce);
      expect(inFlightReaps).toHaveLength(1);
      const outstandingReap = inFlightReaps[0]!;
      expect(outstandingReap.reapId).toBeDefined();

      // Terminate backend #1 completely (dropping all in-memory registry state).
      await runtime!.dispose();
      runtime = null;

      // Backend #2 boots fresh against the same SQLite database.
      await createHarness({
        readModel,
        inactivityThresholdMs: 1,
        useRealSubscriptionRegistry: true,
        sqlLayer: sharedSqlLayer,
        idleSessionImplementations: {
          reapIdleCodexSession: (input) => Effect.sync(() => executeDaemonReap(input)),
          fenceIdleCodexReap: (input) =>
            Effect.sync(() => {
              fencedReapIds.add(input.reapId);
            }),
        },
      });
      const backend2Registry = await runtime!.runPromise(
        Effect.service(ThreadDetailSubscriptionRegistry),
      );

      // Reopening the thread on backend #2 sees backend #1's durable reapId.
      await runtime!.runPromise(
        Effect.gen(function* () {
          const lease = yield* backend2Registry.acquire!(threadId);
          expect(lease.uncertainReapAttemptIds).toEqual([outstandingReap.reapId]);

          // A failed fence must fail closed and retain the durable row.
          const failedFence = yield* fenceUncertainCodexReapAttemptsForReopen({
            threadId,
            reapIds: lease.uncertainReapAttemptIds,
            fenceIdleCodexReap: () =>
              Effect.fail(
                new ProviderAdapterRequestError({
                  provider: "provider-daemon",
                  method: "fenceIdleCodexReap",
                  detail: "daemon temporarily unreachable",
                }),
              ),
            clearUncertainReapAttempt: backend2Registry.clearUncertainReapAttempt,
          }).pipe(Effect.exit);
          expect(Exit.isFailure(failedFence)).toBe(true);
          expect(yield* backend2Registry.getUncertainReapAttempts!(threadId)).toEqual([
            outstandingReap.reapId,
          ]);

          // Once the daemon acknowledges fencing, backend #2 clears the durable
          // row and backend #1's delayed reap is rejected by the daemon.
          yield* fenceUncertainCodexReapAttemptsForReopen({
            threadId,
            reapIds: lease.uncertainReapAttemptIds,
            fenceIdleCodexReap: (input) =>
              Effect.sync(() => {
                fencedReapIds.add(input.reapId);
              }),
            clearUncertainReapAttempt: backend2Registry.clearUncertainReapAttempt,
          });
          expect(yield* backend2Registry.getUncertainReapAttempts!(threadId)).toEqual([]);
          expect(executeDaemonReap(outstandingReap)).toBe(false);
          expect(sessionAlive).toBe(true);

          yield* lease.commit;
          yield* lease.release;
        }),
      );
    } finally {
      await sharedSqlRuntime.dispose();
    }
  });

  it("reaps idle Codex sessions for archived and soft-deleted chats", async () => {
    const projectId = ProjectId.make("project-reaper-archived");
    const activeThreadId = ThreadId.make("thread-codex-active-idle");
    const archivedThreadId = ThreadId.make("thread-codex-archived-idle");
    const deletedThreadId = ThreadId.make("thread-codex-soft-deleted-idle");
    const instanceId = ProviderInstanceId.make("codex_default");
    const activeRuntimeId = SubagentRuntimeId.make("55555555-5555-4555-8555-555555555555");
    const archivedRuntimeId = SubagentRuntimeId.make("66666666-6666-4666-8666-666666666666");
    const deletedRuntimeId = SubagentRuntimeId.make("77777777-7777-4777-8777-777777777777");
    const now = "2026-04-14T00:00:00.000Z";
    const reapedThreadIds: ThreadId[] = [];
    const unsupported = () => Effect.die("unused");
    const providerService: ProviderServiceShape = {
      startSession: () => unsupported(),
      forkSession: () => unsupported(),
      discardSessionFork: () => unsupported(),
      sendTurn: () => unsupported(),
      steerTurn: () => unsupported(),
      loginProvider: () => unsupported(),
      controlTask: () => unsupported(),
      interruptTurn: () => unsupported(),
      respondToRequest: () => unsupported(),
      respondToUserInput: () => unsupported(),
      respondToInteraction: () => unsupported(),
      resolveInteractionUrl: () => unsupported(),
      snoozeUserInput: () => unsupported(),
      stopSession: () => unsupported(),
      reapIdleCodexSession: (input) =>
        Effect.sync(() => {
          reapedThreadIds.push(input.threadId);
          return true;
        }),
      fenceIdleCodexReap: () => Effect.void,
      quiesceThreadForHardDelete: () => Effect.void,
      restartProviderRuntime: () => unsupported(),
      listSessions: () => Effect.succeed([]),
      getCapabilities: () => unsupported(),
      getInstanceInfo: () => unsupported(),
      rollbackConversation: () => unsupported(),
      compactThread: () => unsupported(),
      setGoal: () => unsupported(),
      clearGoal: () => unsupported(),
      readSubagentDetail: () => unsupported(),
      streamEvents: Stream.empty,
    };

    const sqlRuntime = ManagedRuntime.make(
      makeProviderSessionReaperLive({
        inactivityThresholdMs: 1,
        sweepIntervalMs: 60_000,
      }).pipe(
        Layer.provideMerge(
          ProviderSessionDirectoryLive.pipe(Layer.provide(ProviderSessionRuntimeRepositoryLive)),
        ),
        Layer.provideMerge(ProviderSessionRuntimeRepositoryLive),
        Layer.provideMerge(Layer.succeed(ProviderService, providerService)),
        Layer.provideMerge(ThreadDetailSubscriptionRegistryLive),
        Layer.provideMerge(OrchestrationProjectionSnapshotQueryLive),
        Layer.provideMerge(
          Layer.succeed(RepositoryIdentityResolver, {
            resolve: () => Effect.succeed(null),
          }),
        ),
        Layer.provideMerge(SqlitePersistenceTest),
        Layer.provideMerge(NodeServices.layer),
      ),
    );
    try {
      await sqlRuntime.runPromise(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const repository = yield* ProviderSessionRuntimeRepository;
          const query = yield* ProjectionSnapshotQuery;
          const reaper = yield* ProviderSessionReaper;

          yield* sql`
            INSERT INTO projection_projects (
              project_id, title, workspace_root, default_model_selection_json,
              scripts_json, created_at, updated_at, deleted_at
            ) VALUES (
              ${projectId}, 'Archived Reaper Project', '/tmp/archived-reaper',
              '{"instanceId":"codex_default","model":"gpt-5-codex"}',
              '[]', ${now}, ${now}, NULL
            )
          `;
          for (const entry of [
            { id: activeThreadId, runtimeId: activeRuntimeId, archivedAt: null, deletedAt: null },
            {
              id: archivedThreadId,
              runtimeId: archivedRuntimeId,
              archivedAt: now,
              deletedAt: null,
            },
            { id: deletedThreadId, runtimeId: deletedRuntimeId, archivedAt: null, deletedAt: now },
          ]) {
            yield* sql`
              INSERT INTO projection_threads (
                thread_id, project_id, title, model_selection_json,
                runtime_mode, interaction_mode, branch, worktree_path,
                latest_turn_id, created_at, updated_at, archived_at, deleted_at
              ) VALUES (
                ${entry.id}, ${projectId}, 'Codex Chat',
                '{"instanceId":"codex_default","model":"gpt-5-codex"}',
                'full-access', 'default', NULL, NULL,
                NULL, ${now}, ${now}, ${entry.archivedAt}, ${entry.deletedAt}
              )
            `;
            yield* sql`
              INSERT INTO projection_thread_sessions (
                thread_id, status, provider_name, provider_instance_id,
                runtime_mode, subagent_runtime_id, active_turn_id, last_error, updated_at
              ) VALUES (
                ${entry.id}, 'ready', 'codex', ${instanceId},
                'full-access', ${entry.runtimeId}, NULL, NULL, ${now}
              )
            `;
            yield* repository.upsert({
              threadId: entry.id,
              providerName: "codex",
              providerInstanceId: instanceId,
              adapterKey: "codex",
              runtimeMode: "full-access",
              status: "running",
              lastSeenAt: now,
              resumeCursor: { opaque: `resume-${entry.id}` },
              runtimePayload: { subagentRuntimeId: entry.runtimeId },
            });
          }

          for (const hiddenThreadId of [archivedThreadId, deletedThreadId]) {
            expect(Option.isNone(yield* query.getThreadShellById(hiddenThreadId))).toBe(true);
            expect(Option.isSome(yield* query.getThreadShellForIdleReap!(hiddenThreadId))).toBe(
              true,
            );
          }

          yield* Effect.sleep("15 millis");
          yield* reaper.runSweepOnce;
        }),
      );
      expect(reapedThreadIds.toSorted()).toEqual(
        [activeThreadId, archivedThreadId, deletedThreadId].toSorted(),
      );
    } finally {
      await sqlRuntime.dispose();
    }
  });

  it("reaps oldest idle overflow sessions beyond maxWarmIdleSessions via locked reapIdleSession while preserving warm and pending-attention sessions", async () => {
    const nowMs = await Effect.runPromise(Clock.currentTimeMillis);
    const isoAgo = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(nowMs - ms));

    const oldestPending = ThreadId.make("thread-lru-pending-approval");
    const oldestEvictable = ThreadId.make("thread-lru-evict-1");
    const secondEvictable = ThreadId.make("thread-lru-evict-2");
    const warmNewestA = ThreadId.make("thread-lru-warm-a");
    const warmNewestB = ThreadId.make("thread-lru-warm-b");
    const updatedAt = isoAgo(60_000);
    const reapedCalls: Array<{
      readonly threadId: ThreadId;
      readonly provider: string;
      readonly providerInstanceId: ProviderInstanceId;
      readonly expectedLastSeenAt: string;
    }> = [];
    const reapIdleSession = vi.fn<NonNullable<ProviderServiceShape["reapIdleSession"]>>((input) =>
      Effect.sync(() => {
        reapedCalls.push(input);
        return true;
      }),
    );

    const harness = await createHarness({
      inactivityThresholdMs: 10 * 60 * 1_000,
      overflowInactivityThresholdMs: 2 * 60 * 1_000,
      maxWarmIdleSessions: 3,
      listSessions: () =>
        Effect.succeed(
          [oldestPending, oldestEvictable, secondEvictable, warmNewestA, warmNewestB].map(
            (threadId) => ({
              threadId,
              provider: ProviderDriverKind.make("opencode"),
              providerInstanceId: ProviderInstanceId.make("opencode"),
              status: "ready",
              runtimeMode: "full-access",
              createdAt: updatedAt,
              updatedAt,
            }),
          ),
        ),
      idleSessionImplementations: { reapIdleSession },
      readModel: makeReadModel([
        {
          id: oldestPending,
          hasPendingApprovals: true,
          session: {
            threadId: oldestPending,
            status: "ready",
            providerName: "opencode" as const,
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt,
          },
        },
        ...[oldestEvictable, secondEvictable, warmNewestA, warmNewestB].map((id) => ({
          id,
          session: {
            threadId: id,
            status: "ready" as const,
            providerName: "opencode" as const,
            runtimeMode: "full-access" as const,
            activeTurnId: null,
            lastError: null,
            updatedAt,
          },
        })),
      ]),
    });

    const repository = await runtime!.runPromise(Effect.service(ProviderSessionRuntimeRepository));
    const entries: ReadonlyArray<readonly [ThreadId, number]> = [
      [oldestPending, 8 * 60 * 1_000],
      [oldestEvictable, 6 * 60 * 1_000],
      [secondEvictable, 4 * 60 * 1_000],
      [warmNewestA, 3 * 60 * 1_000],
      [warmNewestB, 1 * 60 * 1_000],
    ];
    for (const [threadId, ageMs] of entries) {
      await runtime!.runPromise(
        repository.upsert({
          threadId,
          providerName: "opencode",
          providerInstanceId: null,
          adapterKey: "opencode",
          runtimeMode: "full-access",
          status: "running",
          lastSeenAt: isoAgo(ageMs),
          resumeCursor: { sessionId: `oc-${threadId}` },
          runtimePayload: null,
        }),
      );
    }

    const reaper = await runtime!.runPromise(Effect.service(ProviderSessionReaper));
    await runtime!.runPromise(reaper.runSweepOnce);

    // 5 live sessions with cap=3: oldestPending has pending approval so it is skipped,
    // leaving oldestEvictable and secondEvictable (>2m idle) reaped via locked
    // reapIdleSession to reach 3 live sessions. warmNewestA (3m < 10m) and
    // warmNewestB (1m < 10m) remain warm, and unconditional stopSession is never used.
    expect(harness.stopSession).not.toHaveBeenCalled();
    expect(reapedCalls.map((call) => call.threadId)).toEqual([oldestEvictable, secondEvictable]);
    expect(reapedCalls.map((call) => call.expectedLastSeenAt)).toEqual([
      isoAgo(6 * 60 * 1_000),
      isoAgo(4 * 60 * 1_000),
    ]);
  });

  it("keeps one native owner warm despite stale runtime bindings", async () => {
    const nowMs = await Effect.runPromise(Clock.currentTimeMillis);
    const recent = DateTime.formatIso(DateTime.makeUnsafe(nowMs - 3 * 60_000));
    const old = DateTime.formatIso(DateTime.makeUnsafe(nowMs - 60 * 60_000));
    const live = ThreadId.make("audit-only-live-owner");
    const providerInstanceId = ProviderInstanceId.make("opencode");
    const reapIdleSession = vi.fn<NonNullable<ProviderServiceShape["reapIdleSession"]>>((input) =>
      Effect.succeed(input.threadId === live),
    );
    await createHarness({
      inactivityThresholdMs: 10 * 60_000,
      overflowInactivityThresholdMs: 2 * 60_000,
      maxWarmIdleSessions: 3,
      idleSessionImplementations: { reapIdleSession },
      listSessions: () =>
        Effect.succeed([
          {
            threadId: live,
            provider: ProviderDriverKind.make("opencode"),
            providerInstanceId,
            status: "ready",
            runtimeMode: "full-access",
            createdAt: recent,
            updatedAt: recent,
          },
        ]),
      readModel: makeReadModel([
        {
          id: live,
          session: {
            threadId: live,
            status: "ready",
            providerName: "opencode",
            providerInstanceId,
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: recent,
          },
        },
      ]),
    });
    const repository = await runtime!.runPromise(Effect.service(ProviderSessionRuntimeRepository));
    for (const threadId of [
      ThreadId.make("audit-stale-a"),
      ThreadId.make("audit-stale-b"),
      ThreadId.make("audit-stale-c"),
      live,
    ]) {
      await runtime!.runPromise(
        repository.upsert({
          threadId,
          providerName: "opencode",
          providerInstanceId,
          adapterKey: "opencode",
          runtimeMode: "full-access",
          status: "running",
          lastSeenAt: threadId === live ? recent : old,
          resumeCursor: { sessionId: String(threadId) },
          runtimePayload: null,
        }),
      );
    }
    const reaper = await runtime!.runPromise(Effect.service(ProviderSessionReaper));
    await runtime!.runPromise(reaper.runSweepOnce);
    expect(reapIdleSession).not.toHaveBeenCalled();
  });

  it("never falls back to unconditional stopSession when reapIdleSession is unavailable", async () => {
    const threadId = ThreadId.make("thread-opencode-no-reap-method");
    const staleAt = "2026-04-14T00:00:00.000Z";

    const harness = await createHarness({
      inactivityThresholdMs: 1_000,
      readModel: makeReadModel([
        {
          id: threadId,
          session: {
            threadId,
            status: "ready",
            providerName: "opencode" as const,
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: staleAt,
          },
        },
      ]),
    });

    const repository = await runtime!.runPromise(Effect.service(ProviderSessionRuntimeRepository));
    await runtime!.runPromise(
      repository.upsert({
        threadId,
        providerName: "opencode",
        providerInstanceId: null,
        adapterKey: "opencode",
        runtimeMode: "full-access",
        status: "running",
        lastSeenAt: staleAt,
        resumeCursor: { sessionId: "oc-no-reap" },
        runtimePayload: null,
      }),
    );

    const reaper = await runtime!.runPromise(Effect.service(ProviderSessionReaper));
    await runtime!.runPromise(reaper.runSweepOnce);

    expect(harness.stopSession).not.toHaveBeenCalled();
  });

  it("passes interrupted and failed OpenCode projections to the locked idle check", async () => {
    const staleAt = "2026-04-14T00:00:00.000Z";
    const interrupted = ThreadId.make("thread-opencode-interrupted");
    const failed = ThreadId.make("thread-opencode-failed");
    const stopped = ThreadId.make("thread-opencode-stopped");
    const reapIdleSession = vi.fn<NonNullable<ProviderServiceShape["reapIdleSession"]>>(() =>
      Effect.succeed(true),
    );
    const states = [
      [interrupted, "interrupted"],
      [failed, "error"],
      [stopped, "stopped"],
    ] as const;
    const harness = await createHarness({
      idleSessionImplementations: { reapIdleSession },
      readModel: makeReadModel(
        states.map(([threadId, status]) => ({
          id: threadId,
          session: {
            threadId,
            status,
            providerName: "opencode",
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: staleAt,
          },
        })),
      ),
    });
    const repository = await runtime!.runPromise(Effect.service(ProviderSessionRuntimeRepository));
    for (const [threadId] of states) {
      await runtime!.runPromise(
        repository.upsert({
          threadId,
          providerName: "opencode",
          providerInstanceId: null,
          adapterKey: "opencode",
          runtimeMode: "full-access",
          status: "running",
          lastSeenAt: staleAt,
          resumeCursor: { sessionId: `oc-${threadId}` },
          runtimePayload: null,
        }),
      );
    }

    const reaper = await runtime!.runPromise(Effect.service(ProviderSessionReaper));
    await runtime!.runPromise(reaper.runSweepOnce);

    expect(reapIdleSession.mock.calls.map(([input]) => input.threadId).toSorted()).toEqual([
      failed,
      interrupted,
    ]);
    expect(harness.stopSession).not.toHaveBeenCalled();
  });

  it("checks archived/deleted thread shells via getThreadShellForIdleReap for non-Codex providers", async () => {
    const archivedBusyThread = ThreadId.make("thread-opencode-archived-busy");
    const archivedPendingThread = ThreadId.make("thread-grok-archived-pending");
    const staleAt = "2026-04-14T00:00:00.000Z";
    const reapIdleSession = vi.fn<NonNullable<ProviderServiceShape["reapIdleSession"]>>(() =>
      Effect.succeed(true),
    );
    const archivedShells = makeReadModel([
      {
        id: archivedBusyThread,
        session: {
          threadId: archivedBusyThread,
          status: "running",
          providerName: "opencode" as const,
          runtimeMode: "full-access",
          activeTurnId: TurnId.make("turn-archived-active"),
          lastError: null,
          updatedAt: staleAt,
        },
      },
      {
        id: archivedPendingThread,
        hasPendingApprovals: true,
        session: {
          threadId: archivedPendingThread,
          status: "ready",
          providerName: "grok",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: staleAt,
        },
      },
    ]);

    const harness = await createHarness({
      inactivityThresholdMs: 1_000,
      idleSessionImplementations: { reapIdleSession },
      // Active-only getThreadShellById omits archived/deleted threads.
      readModel: makeReadModel([]),
      getThreadShellForIdleReap: (threadId) =>
        Effect.succeed(
          Option.fromNullishOr(archivedShells.threads.find((thread) => thread.id === threadId)),
        ),
    });

    const repository = await runtime!.runPromise(Effect.service(ProviderSessionRuntimeRepository));
    for (const [threadId, providerName] of [
      [archivedBusyThread, "opencode"],
      [archivedPendingThread, "grok"],
    ] as const) {
      await runtime!.runPromise(
        repository.upsert({
          threadId,
          providerName,
          providerInstanceId: null,
          adapterKey: providerName,
          runtimeMode: "full-access",
          status: "running",
          lastSeenAt: staleAt,
          resumeCursor: { opaque: threadId },
          runtimePayload: null,
        }),
      );
    }

    const reaper = await runtime!.runPromise(Effect.service(ProviderSessionReaper));
    await runtime!.runPromise(reaper.runSweepOnce);

    expect(reapIdleSession).not.toHaveBeenCalled();
    expect(harness.stopSession).not.toHaveBeenCalled();
  });

  it("never reaps idle OpenCode or Grok sessions while approvals or user input are pending", async () => {
    const approvalThread = ThreadId.make("thread-opencode-pending-approval");
    const questionThread = ThreadId.make("thread-grok-pending-question");
    const busyThread = ThreadId.make("thread-opencode-starting");
    const staleAt = "2026-04-14T00:00:00.000Z";
    const reapIdleSession = vi.fn<NonNullable<ProviderServiceShape["reapIdleSession"]>>(() =>
      Effect.succeed(true),
    );

    const harness = await createHarness({
      inactivityThresholdMs: 1_000,
      idleSessionImplementations: { reapIdleSession },
      readModel: makeReadModel([
        {
          id: approvalThread,
          hasPendingApprovals: true,
          session: {
            threadId: approvalThread,
            status: "ready",
            providerName: "opencode" as const,
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: staleAt,
          },
        },
        {
          id: questionThread,
          hasPendingUserInput: true,
          session: {
            threadId: questionThread,
            status: "ready",
            providerName: "grok",
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: staleAt,
          },
        },
        {
          id: busyThread,
          session: {
            threadId: busyThread,
            status: "starting",
            providerName: "opencode" as const,
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: staleAt,
          },
        },
      ]),
    });

    const repository = await runtime!.runPromise(Effect.service(ProviderSessionRuntimeRepository));
    for (const [threadId, providerName] of [
      [approvalThread, "opencode"],
      [questionThread, "grok"],
      [busyThread, "opencode"],
    ] as const) {
      await runtime!.runPromise(
        repository.upsert({
          threadId,
          providerName,
          providerInstanceId: null,
          adapterKey: providerName,
          runtimeMode: "full-access",
          status: "running",
          lastSeenAt: staleAt,
          resumeCursor: { opaque: threadId },
          runtimePayload: null,
        }),
      );
    }

    const reaper = await runtime!.runPromise(Effect.service(ProviderSessionReaper));
    await runtime!.runPromise(reaper.runSweepOnce);

    expect(reapIdleSession).not.toHaveBeenCalled();
    expect(harness.stopSession).not.toHaveBeenCalled();
  });

  it.each(["gemini", "claudeAgent"] as const)(
    "reaps idle %s sessions after interrupt, error, or archive unless background work or attention remains",
    async (provider) => {
      const now = "2026-01-01T00:00:00.000Z";
      const providerInstanceId = ProviderInstanceId.make(`${provider}-reaper-states`);
      const runtimeId = SubagentRuntimeId.make("be87bfb6-1802-48d4-898a-f0d4fe976a00");
      const liveWork = { runtimeId, taskCount: 1, agentCount: 0 };

      const interruptedIdle = ThreadId.make(`thread-${provider}-interrupted-idle`);
      const errorIdle = ThreadId.make(`thread-${provider}-error-idle`);
      const archivedIdle = ThreadId.make(`thread-${provider}-archived-idle`);
      const interruptedWithWork = ThreadId.make(`thread-${provider}-interrupted-work`);
      const errorWithApproval = ThreadId.make(`thread-${provider}-error-approval`);
      const archivedWithQuestion = ThreadId.make(`thread-${provider}-archived-question`);

      const readModel = makeReadModel([
        {
          id: interruptedIdle,
          session: {
            threadId: interruptedIdle,
            status: "interrupted",
            providerName: provider,
            providerInstanceId,
            subagentRuntimeId: runtimeId,
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
        },
        {
          id: errorIdle,
          session: {
            threadId: errorIdle,
            status: "error",
            providerName: provider,
            providerInstanceId,
            subagentRuntimeId: runtimeId,
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: "Previous turn failed",
            updatedAt: now,
          },
        },
        {
          id: archivedIdle,
          archivedAt: "2026-04-14T00:00:00.000Z",
          session: {
            threadId: archivedIdle,
            status: "ready",
            providerName: provider,
            providerInstanceId,
            subagentRuntimeId: runtimeId,
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
        },
        {
          id: interruptedWithWork,
          liveWork,
          session: {
            threadId: interruptedWithWork,
            status: "interrupted",
            providerName: provider,
            providerInstanceId,
            subagentRuntimeId: runtimeId,
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
        },
        {
          id: errorWithApproval,
          hasPendingApprovals: true,
          session: {
            threadId: errorWithApproval,
            status: "error",
            providerName: provider,
            providerInstanceId,
            subagentRuntimeId: runtimeId,
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: "Previous turn failed",
            updatedAt: now,
          },
        },
        {
          id: archivedWithQuestion,
          archivedAt: "2026-04-14T00:00:00.000Z",
          hasPendingUserInput: true,
          session: {
            threadId: archivedWithQuestion,
            status: "ready",
            providerName: provider,
            providerInstanceId,
            subagentRuntimeId: runtimeId,
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
        },
      ]);

      const retired = new Set<ThreadId>();
      const method = provider === "gemini" ? "reapIdleGeminiSession" : "reapIdleClaudeSession";
      const harness = await createHarness({
        readModel,
        idleSessionImplementations: {
          [method]: (request: ProviderReapIdleSessionInput) =>
            Effect.sync(() => {
              expect(request.providerInstanceId).toBe(providerInstanceId);
              expect(request.runtimeId).toBe(runtimeId);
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
      await runtime!.runPromise(reaper.runSweepOnce);

      expect(retired).toEqual(new Set([interruptedIdle, errorIdle, archivedIdle]));
      expect(harness.stoppedThreadIds.size).toBe(0);
    },
  );
});
