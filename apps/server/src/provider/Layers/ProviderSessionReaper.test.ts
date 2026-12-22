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
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ProjectionSnapshotQuery } from "../../orchestration/Services/ProjectionSnapshotQuery.ts";
import {
  ThreadDetailSubscriptionRegistry,
  type ThreadDetailSubscriptionSnapshot,
} from "../../orchestration/Services/ThreadDetailSubscriptionRegistry.ts";
import { SqlitePersistenceTest } from "../../persistence/Sqlite.test.fixture.ts";
import { ProviderSessionRuntimeRepositoryLive } from "../../persistence/Layers/ProviderSessionRuntime.ts";
import { ProviderSessionRuntimeRepository } from "../../persistence/Services/ProviderSessionRuntime.ts";
import { ProviderValidationError } from "../Errors.ts";
import { ProviderSessionReaper } from "../Services/ProviderSessionReaper.ts";
import { ProviderService, type ProviderServiceShape } from "../Services/ProviderService.ts";
import { ProviderSessionDirectoryLive } from "./ProviderSessionDirectory.ts";
import { makeProviderSessionReaperLive } from "./ProviderSessionReaper.ts";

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
      readonly providerName: "codex" | "claudeAgent" | "gemini" | "muse" | "grok";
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
    ProviderSessionReaper | ProviderSessionRuntimeRepository,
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
    readonly threadDetailSubscriptionSnapshot?: (
      threadId: ThreadId,
    ) => ThreadDetailSubscriptionSnapshot;
    readonly stopSessionImplementation?: (input: {
      readonly threadId: ThreadId;
    }) => ReturnType<ProviderServiceShape["stopSession"]>;
    readonly idleSessionImplementations?: Pick<
      ProviderServiceShape,
      | "reapIdleGeminiSession"
      | "reapIdleMuseSession"
      | "reapIdleClaudeSession"
      | "reapIdleCodexSession"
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

    const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
      Layer.provide(SqlitePersistenceTest),
    );
    const providerSessionDirectoryLayer = ProviderSessionDirectoryLive.pipe(
      Layer.provide(runtimeRepositoryLayer),
    );
    const layer = makeProviderSessionReaperLive({
      inactivityThresholdMs: 30 * 60 * 1_000,
      sweepIntervalMs: 60_000,
    }).pipe(
      Layer.provideMerge(providerSessionDirectoryLayer),
      Layer.provideMerge(runtimeRepositoryLayer),
      Layer.provideMerge(Layer.succeed(ProviderService, providerService)),
      Layer.provideMerge(
        Layer.succeed(ThreadDetailSubscriptionRegistry, threadDetailSubscriptionRegistry),
      ),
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
          getThreadShellById: (threadId) => {
            const found = input.readModel.threads.find(
              (thread) =>
                thread.id === threadId && thread.archivedAt === null && thread.deletedAt === null,
            );
            return Effect.succeed(found ? Option.some(found) : Option.none());
          },
          getThreadShellByIdIncludingArchived: (threadId) => {
            const found = input.readModel.threads.find(
              (thread) => thread.id === threadId && thread.deletedAt === null,
            );
            return Effect.succeed(found ? Option.some(found) : Option.none());
          },
          getPostTerminalStaleSteerCandidates: () => Effect.die("unused"),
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

  it.each(["gemini", "muse", "claudeAgent"] as const)(
    "keeps a quiet %s root while its exact background work, pending input, or newer owner is present",
    async (provider) => {
      const now = "2026-01-01T00:00:00.000Z";
      const providerInstanceId = ProviderInstanceId.make(`${provider}-reaper`);
      const runtimeId = SubagentRuntimeId.make("be87bfb6-1802-48d4-898a-f0d4fe976a00");
      const replacementId = SubagentRuntimeId.make("71b4bd8e-305d-46d2-b1ce-6f1960147856");
      const liveWork = { runtimeId, taskCount: 1, agentCount: 0 };
      const live = ThreadId.make("thread-detached");
      const pendingApproval = ThreadId.make("thread-pending-approval");
      const pendingQuestion = ThreadId.make("thread-pending-question");
      const replaced = ThreadId.make("thread-replaced");
      const otherAccount = ThreadId.make("thread-other-account");
      const idle = ThreadId.make("thread-idle");
      const readModel = makeReadModel(
        [live, pendingApproval, pendingQuestion, replaced, otherAccount, idle].map((threadId) => ({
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
          ...(threadId === live ? { liveWork } : {}),
          hasPendingApprovals: threadId === pendingApproval,
          hasPendingUserInput: threadId === pendingQuestion,
        })),
      );
      const retired = new Set<ThreadId>();
      let nativeIdle = false;
      const method =
        provider === "gemini"
          ? "reapIdleGeminiSession"
          : provider === "muse"
            ? "reapIdleMuseSession"
            : "reapIdleClaudeSession";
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

  it("asks only the exact idle Codex owner after both inactivity and unsubscribe windows", async () => {
    // One sweep compares otherwise identical sessions. Keep the two clocks
    // independent so an implementation that consults only one fails here.
    const now = await Effect.runPromise(Clock.currentTimeMillis);
    const stale = now - 60 * 60 * 1_000;
    const observedLastSeenAt = DateTime.formatIso(DateTime.makeUnsafe(stale));
    const providerInstanceId = ProviderInstanceId.make("codex-reaper");
    const runtimeId = SubagentRuntimeId.make("65afbe61-8afb-41ef-b8a4-03bfa7122401");
    const replacement = SubagentRuntimeId.make("c3a207f4-c65f-4a20-8980-11a3c9eaf468");
    const cases = [
      "subscribed",
      "recently-unsubscribed",
      "recent-activity",
      "stopped",
      "active-root",
      "child-only",
      "detached-task",
      "approval",
      "question",
      "replaced",
      "other-account",
      "legacy",
      "idle",
    ] as const;
    const readModel = makeReadModel(
      cases.map((scenario) => {
        const threadId = ThreadId.make(scenario);
        return {
          id: threadId,
          session: {
            threadId,
            status: "ready",
            providerName: "codex",
            providerInstanceId:
              scenario === "other-account"
                ? ProviderInstanceId.make("codex-other")
                : providerInstanceId,
            subagentRuntimeId: scenario === "replaced" ? replacement : runtimeId,
            runtimeMode: "full-access",
            activeTurnId: scenario === "active-root" ? TurnId.make("still-working") : null,
            lastError: null,
            updatedAt: observedLastSeenAt,
          },
          ...(scenario === "child-only" || scenario === "detached-task"
            ? {
                liveWork: {
                  runtimeId,
                  agentCount: scenario === "child-only" ? 1 : 0,
                  taskCount: scenario === "detached-task" ? 1 : 0,
                },
              }
            : {}),
          hasPendingApprovals: scenario === "approval",
          hasPendingUserInput: scenario === "question",
        };
      }),
    );
    const reap = vi.fn<NonNullable<ProviderServiceShape["reapIdleCodexSession"]>>(() =>
      Effect.succeed(false),
    );
    const harness = await createHarness({
      readModel,
      threadDetailSubscriptionSnapshot: (id) => ({
        subscriberCount: id === "subscribed" ? 1 : 0,
        noSubscribersSinceMs: id === "recently-unsubscribed" ? now : stale,
      }),
      idleSessionImplementations: { reapIdleCodexSession: reap },
    });
    const repository = await runtime!.runPromise(Effect.service(ProviderSessionRuntimeRepository));
    await runtime!.runPromise(
      Effect.forEach(readModel.threads, ({ id }) =>
        repository.upsert({
          threadId: id,
          providerName: "codex",
          providerInstanceId,
          adapterKey: "codex",
          runtimeMode: "full-access",
          status: id === "stopped" ? "stopped" : "running",
          lastSeenAt:
            id === "recent-activity"
              ? DateTime.formatIso(DateTime.makeUnsafe(now))
              : observedLastSeenAt,
          resumeCursor: { opaque: "resume-codex" },
          runtimePayload: id === "legacy" ? null : { subagentRuntimeId: runtimeId },
        }),
      ),
    );
    const reaper = await runtime!.runPromise(Effect.service(ProviderSessionReaper));
    const target = {
      threadId: ThreadId.make("idle"),
      providerInstanceId,
      runtimeId,
      observedLastSeenAt,
    };

    // Even an apparently idle projection can race new work. A native refusal
    // must preserve the owner and its cursor until a later independent sweep.
    await runtime!.runPromise(reaper.runSweepOnce);
    expect(reap).toHaveBeenCalledExactlyOnceWith(target);
    expect(harness.stopSession).not.toHaveBeenCalled();
    reap.mockClear().mockImplementation(() => Effect.succeed(true));
    await runtime!.runPromise(reaper.runSweepOnce);
    expect(reap).toHaveBeenCalledExactlyOnceWith(target);
    expect(harness.stopSession).not.toHaveBeenCalled();
    for (const { id } of readModel.threads) {
      const binding = Option.getOrThrow(
        await runtime!.runPromise(repository.getByThreadId({ threadId: id })),
      );
      expect(binding.resumeCursor).toEqual({ opaque: "resume-codex" });
    }
  });

  // These cases still exercise generic stopSession on a driver that actually
  // uses it. Codex must never reach this fallback, even on an RPC failure.
  it("continues reaping other sessions when one stop attempt fails", async () => {
    const failedThreadId = ThreadId.make("thread-reaper-stop-failure");
    const reapedThreadId = ThreadId.make("thread-reaper-stop-success");
    const now = "2026-01-01T00:00:00.000Z";
    const harness = await createHarness({
      readModel: makeReadModel([
        {
          id: failedThreadId,
          session: {
            threadId: failedThreadId,
            status: "ready",
            providerName: "grok",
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
            providerName: "grok",
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
        },
      ]),
      stopSessionImplementation: (request) =>
        request.threadId === failedThreadId
          ? Effect.fail(
              new ProviderValidationError({
                operation: "ProviderSessionReaper.test",
                issue: "simulated stop failure",
              }),
            )
          : Effect.void,
    });
    const repository = await runtime!.runPromise(Effect.service(ProviderSessionRuntimeRepository));

    await runtime!.runPromise(
      repository.upsert({
        threadId: failedThreadId,
        providerName: "grok",
        providerInstanceId: null,
        adapterKey: "grok",
        runtimeMode: "full-access",
        status: "running",
        lastSeenAt: "2026-04-14T00:00:00.000Z",
        resumeCursor: {
          opaque: "resume-failure",
        },
        runtimePayload: null,
      }),
    );
    await runtime!.runPromise(
      repository.upsert({
        threadId: reapedThreadId,
        providerName: "grok",
        providerInstanceId: null,
        adapterKey: "grok",
        runtimeMode: "full-access",
        status: "running",
        lastSeenAt: "2026-04-14T00:01:00.000Z",
        resumeCursor: {
          opaque: "resume-success",
        },
        runtimePayload: null,
      }),
    );

    const reaper = await runtime!.runPromise(Effect.service(ProviderSessionReaper));
    await runtime!.runPromise(reaper.runSweepOnce);

    expect(harness.stopSession.mock.calls.map(([request]) => request.threadId)).toEqual([
      failedThreadId,
      reapedThreadId,
    ]);
  });

  it("continues reaping other sessions when one stop attempt defects", async () => {
    const defectThreadId = ThreadId.make("thread-reaper-stop-defect");
    const reapedThreadId = ThreadId.make("thread-reaper-stop-after-defect");
    const now = "2026-01-01T00:00:00.000Z";
    const harness = await createHarness({
      readModel: makeReadModel([
        {
          id: defectThreadId,
          session: {
            threadId: defectThreadId,
            status: "ready",
            providerName: "grok",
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
            providerName: "grok",
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
        },
      ]),
      stopSessionImplementation: (request) =>
        request.threadId === defectThreadId
          ? Effect.die(new Error("simulated stop defect"))
          : Effect.void,
    });
    const repository = await runtime!.runPromise(Effect.service(ProviderSessionRuntimeRepository));

    await runtime!.runPromise(
      repository.upsert({
        threadId: defectThreadId,
        providerName: "grok",
        providerInstanceId: null,
        adapterKey: "grok",
        runtimeMode: "full-access",
        status: "running",
        lastSeenAt: "2026-04-14T00:00:00.000Z",
        resumeCursor: {
          opaque: "resume-defect",
        },
        runtimePayload: null,
      }),
    );
    await runtime!.runPromise(
      repository.upsert({
        threadId: reapedThreadId,
        providerName: "grok",
        providerInstanceId: null,
        adapterKey: "grok",
        runtimeMode: "full-access",
        status: "running",
        lastSeenAt: "2026-04-14T00:01:00.000Z",
        resumeCursor: {
          opaque: "resume-after-defect",
        },
        runtimePayload: null,
      }),
    );

    const reaper = await runtime!.runPromise(Effect.service(ProviderSessionReaper));
    await runtime!.runPromise(reaper.runSweepOnce);

    expect(harness.stopSession.mock.calls.map(([request]) => request.threadId)).toEqual([
      defectThreadId,
      reapedThreadId,
    ]);
  });

  it.each(["gemini", "muse", "claudeAgent"] as const)(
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
      const method =
        provider === "gemini"
          ? "reapIdleGeminiSession"
          : provider === "muse"
            ? "reapIdleMuseSession"
            : "reapIdleClaudeSession";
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
