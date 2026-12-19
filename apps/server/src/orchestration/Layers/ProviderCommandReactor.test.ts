import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Data from "effect/Data";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
// @effect-diagnostics nodeBuiltinImport:off
import fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setImmediate as waitForEventLoopTurn } from "node:timers/promises";

import {
  ApprovalRequestId,
  CheckpointRef,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EventId,
  MessageId,
  ModelSelection,
  ProjectId,
  PROVIDER_SESSION_TITLE_MAX_CHARS,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderRuntimeEvent,
  ProviderSession,
  SubagentRuntimeId,
  ThreadId,
  TurnId,
  type ChatAttachment,
  type ProviderThreadGoal,
  type ProviderTurnStartResult,
  type ServerSettings,
} from "@cafecode/contracts";
import { createModelSelection } from "@cafecode/shared/model";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as SqlError from "effect/unstable/sql/SqlError";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFailed,
  onTestFinished,
  vi,
} from "vitest";

import { TextGenerationError } from "@cafecode/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { deriveServerPaths, ServerConfig } from "../../config.ts";
import { PersistenceSqlError } from "../../persistence/Errors.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../../persistence/Layers/OrchestrationEventStore.ts";
import { SqlitePersistenceTest } from "../../persistence/Sqlite.test.fixture.ts";
import { RepositoryIdentityResolver } from "../../project/Services/RepositoryIdentityResolver.ts";
import { buildCodexSteerClientCorrelationId } from "../../provider/codexSteerCorrelation.ts";
import { codexFailedRootPreparationCommitment } from "../../provider/codexFailedRootPreparation.ts";
import {
  ProviderAdapterProcessError,
  ProviderAdapterRequestError,
  ProviderAdapterValidationError,
  ProviderValidationError,
  type ProviderServiceError,
} from "../../provider/Errors.ts";
import {
  ProviderService,
  type ProviderServiceShape,
} from "../../provider/Services/ProviderService.ts";
import {
  ProviderSessionDirectory,
  type ProviderRuntimeBindingWithMetadata,
} from "../../provider/Services/ProviderSessionDirectory.ts";
import {
  ProviderDaemonRpcResponseError,
  toRemoteRequestError,
} from "../../providerDaemon/RemoteProviderService.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { TextGeneration, type TextGenerationShape } from "../../textGeneration/TextGeneration.ts";
import {
  buildCodexTransientFailureMarkerPayload,
  codexRecoveryConversationCommitment,
  codexTransientAcceptanceCommandId,
} from "../providerRuntimeRecovery.ts";
import { seedScheduledFollowUp } from "../scheduledFollowUp.testSupport.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import {
  ProjectionSnapshotQuery,
  type ProjectionAcceptedCodexSteerCandidate,
  type ProjectionSnapshotQueryShape,
} from "../Services/ProjectionSnapshotQuery.ts";
import { ProviderCommandReactor } from "../Services/ProviderCommandReactor.ts";
import { OrchestrationEngineLive } from "./OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "./ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./ProjectionSnapshotQuery.ts";
import { ProviderCommandReactorLive } from "./ProviderCommandReactor.ts";

// Node ESM namespace exports are immutable. Retain the real filesystem by
// default, with one explicit module seam for the no-progress local-I/O test.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, lstat: vi.fn(actual.lstat) };
});

const encodeJsonString = Schema.encodeUnknownSync(Schema.UnknownFromJsonString);
const decodeRecoveryActivityJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      activity: Schema.Struct({ payload: Schema.Record(Schema.String, Schema.Unknown) }),
    }),
  ),
);
class FixturePreparationFailure extends Data.TaggedError("FixturePreparationFailure")<{
  readonly message: string;
}> {}

const asProjectId = (value: string): ProjectId => ProjectId.make(value);
const asApprovalRequestId = (value: string): ApprovalRequestId => ApprovalRequestId.make(value);
const asMessageId = (value: string): MessageId => MessageId.make(value);
const asTurnId = (value: string): TurnId => TurnId.make(value);

// Repository remotes are not part of provider-command admission. These tests
// deliberately use a synthetic project root; keep snapshot reads independent
// of native Git and any unrelated repository which might exist on the host.
const RepositoryIdentityResolverTest = Layer.succeed(RepositoryIdentityResolver, {
  resolve: () => Effect.succeed(null),
});

// Exercise all active metadata paths with a missing helper setting and an
// explicit saved choice. These models intentionally differ from the harness's
// chat model so a caller cannot accidentally use the interactive selection.
const savedHelperSelection = createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.6-sol", [
  { id: "reasoningEffort", value: "low" },
  { id: "fastMode", value: false },
]);
const metadataHelperSelectionCases = [
  {
    name: "default Sol 6.1 Medium",
    settingsOverride: {},
    expected: createModelSelection(ProviderInstanceId.make("codex"), "gpt-6.1-sol", [
      { id: "reasoningEffort", value: "medium" },
    ]),
  },
  {
    name: "saved helper override",
    settingsOverride: { textGenerationModelSelection: savedHelperSelection },
    expected: savedHelperSelection,
  },
] as const;

const liveDurableRuntimeOwnerPayload = () => {
  const now = DateTime.formatIso(DateTime.nowUnsafe());
  return {
    runtimeOwnerId: "00000000-0000-4000-8000-000000000001",
    runtimeOwnerPid: process.pid,
    runtimeOwnerStartedAt: now,
    runtimeOwnerHeartbeatAt: now,
  };
};

const deriveServerPathsSync = (baseDir: string, devUrl: URL | undefined) =>
  Effect.runSync(deriveServerPaths(baseDir, devUrl).pipe(Effect.provide(NodeServices.layer)));

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 2000,
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (true) {
    if (await predicate()) {
      return;
    }
    if (performance.now() >= deadline) {
      throw new Error("Timed out waiting for expectation.");
    }
    // Reactor fibers can enqueue Node I/O while advancing. Yield a macrotask instead of
    // recursively spinning Effect fibers so the work under test gets a deterministic turn.
    await waitForEventLoopTurn();
  }
}

describe("ProviderCommandReactor", () => {
  let runtime: ManagedRuntime.ManagedRuntime<
    | OrchestrationEngineService
    | ProviderCommandReactor
    | ProjectionSnapshotQuery
    | ServerSettingsService
    | SqlClient.SqlClient,
    unknown
  > | null = null;
  let scope: Scope.Closeable | null = null;
  let testClockScope: Scope.Closeable | null = null;
  const createdStateDirs = new Set<string>();
  const createdBaseDirs = new Set<string>();

  afterEach(async () => {
    if (scope) {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
    scope = null;
    if (runtime) {
      await runtime.dispose();
    }
    runtime = null;
    if (testClockScope) {
      await Effect.runPromise(Scope.close(testClockScope, Exit.void));
      testClockScope = null;
    }
    for (const stateDir of createdStateDirs) {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
    createdStateDirs.clear();
    for (const baseDir of createdBaseDirs) {
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
    createdBaseDirs.clear();
  });

  async function createHarness(input?: {
    readonly baseDir?: string;
    readonly threadModelSelection?: ModelSelection;
    readonly textGenerationModelSelection?: ModelSelection;
    readonly missingProviderInstanceIds?: ReadonlySet<string>;
    readonly sessionModelSwitch?: "unsupported" | "restart-resume" | "in-session";
    readonly liveSteer?: "supported" | "unsupported";
    readonly threadGoals?: "supported" | "unsupported";
    readonly manualCompaction?: "supported" | "unsupported";
    readonly startReactor?: boolean;
    readonly getCodexSteerAcceptanceEvidence?: ProjectionSnapshotQueryShape["getCodexSteerAcceptanceEvidence"];
    readonly beforeProjectRead?: Effect.Effect<void, Error>;
    readonly beforeTurnStartFailureDispatch?: Effect.Effect<void>;
    readonly logMessages?: unknown[];
    readonly beforeCodexSteerDeliveryAttemptDispatch?: Effect.Effect<void>;
    readonly beforeCodexRootReplacementDispatch?: Effect.Effect<void>;
    readonly beforeRuntimeRecoveryAttemptDispatch?: Effect.Effect<void>;
    readonly beforeCodexFailedRootDispatch?: Effect.Effect<void>;
    readonly beforeCodexRecoveryAcceptedDispatch?: Effect.Effect<void>;
    readonly beforeTurnConfigurationDispatch?: Effect.Effect<void>;
    readonly providerDisplayNames?: ReadonlyMap<string, string>;
    readonly providerContinuationKeys?: ReadonlyMap<string, string>;
    readonly testClock?: TestClock.TestClock;
    readonly standalone?: boolean;
    readonly subagentConcurrency?: boolean | "unknown";
    readonly codexContextWindow?: boolean | "unknown";
    readonly codexContextCompaction?: boolean | "unknown";
    readonly codexPostTurnCompaction?: boolean;
    readonly isSessionDraining?: (threadId: ThreadId) => boolean;
    readonly codexFailedRootRestart?: boolean | "unknown";
    readonly codexPhasedFailedRootRecovery?: boolean | "unknown";
    /** Sequential positive fixtures model distinct accepted native roots. */
    readonly distinctNativeTurns?: boolean;
    readonly subagentPolicyContinuation?: boolean;
    readonly subagentRuntimeId?: ProviderSession["subagentRuntimeId"];
    readonly providerInstances?: ServerSettings["providerInstances"];
  }) {
    const now = "2026-01-01T00:00:00.000Z";
    const configuredSubagentRuntimeId = input?.subagentRuntimeId;
    const baseDir = input?.baseDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "t3code-reactor-"));
    createdBaseDirs.add(baseDir);
    const { stateDir, systemPromptPath } = deriveServerPathsSync(baseDir, undefined);
    createdStateDirs.add(stateDir);
    const runtimeEventPubSub = Effect.runSync(PubSub.unbounded<ProviderRuntimeEvent>());
    let nextSessionIndex = 1;
    let nextNativeTurnIndex = 1;
    let nextRecoveryGeneration = 150;
    const recoveryTransitions: Array<{
      readonly previous: ProviderSession;
      readonly replacement: ProviderSession;
    }> = [];
    let nextGoalRevision = 1;
    const runtimeSessions: Array<ProviderSession> = [];
    const durableProviderBindings: Array<ProviderRuntimeBindingWithMetadata> = [];
    let providerGoal: ProviderThreadGoal | null = null;
    const goalOperations: string[] = [];
    const compactThread = vi.fn(() => Effect.void);
    const modelSelection = input?.threadModelSelection ?? {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5-codex",
    };
    let readInstanceSettings = (): Effect.Effect<ServerSettings["providerInstances"]> =>
      Effect.succeed(input?.providerInstances ?? {});
    const startSession = vi.fn<ProviderServiceShape["startSession"]>((_, input) =>
      Effect.gen(function* () {
        // Read this fixture's isolated current settings at actual opening, just
        // as the selected adapter does. Never inspect an ambient provider/profile.
        const instanceSettings = yield* readInstanceSettings();
        const sessionIndex = nextSessionIndex++;
        const resumeCursor =
          typeof input === "object" && input !== null && "resumeCursor" in input
            ? input.resumeCursor
            : undefined;
        const threadId =
          typeof input === "object" &&
          input !== null &&
          "threadId" in input &&
          typeof input.threadId === "string"
            ? ThreadId.make(input.threadId)
            : ThreadId.make(`thread-${sessionIndex}`);
        const inputModelSelection =
          typeof input === "object" && input !== null && "modelSelection" in input
            ? (input.modelSelection as ModelSelection | undefined)
            : undefined;
        const providerInstanceId =
          typeof input === "object" && input !== null && "providerInstanceId" in input
            ? (input.providerInstanceId as ProviderInstanceId | undefined)
            : inputModelSelection?.instanceId;
        const provider =
          typeof input === "object" &&
          input !== null &&
          "provider" in input &&
          typeof input.provider === "string"
            ? (input.provider as ProviderSession["provider"])
            : ProviderDriverKind.make(inputModelSelection?.instanceId ?? modelSelection.instanceId);
        const instance =
          providerInstanceId === undefined ? undefined : instanceSettings[providerInstanceId];
        const config =
          instance?.driver === "codex" && instance.enabled !== false ? instance.config : undefined;
        const compactionDescriptor =
          config !== null && typeof config === "object" && !Array.isArray(config)
            ? Object.getOwnPropertyDescriptor(config, "autoCompactTokenLimit")
            : undefined;
        const explicitCompactionRequest =
          compactionDescriptor !== undefined &&
          Object.hasOwn(compactionDescriptor, "value") &&
          typeof compactionDescriptor.value === "number" &&
          Number.isSafeInteger(compactionDescriptor.value) &&
          compactionDescriptor.value > 0
            ? compactionDescriptor.value
            : undefined;
        const session: ProviderSession = {
          provider,
          ...(providerInstanceId ? { providerInstanceId } : {}),
          status: "ready" as const,
          ...(configuredSubagentRuntimeId !== undefined
            ? { subagentRuntimeId: configuredSubagentRuntimeId }
            : {}),
          runtimeMode:
            typeof input === "object" &&
            input !== null &&
            "runtimeMode" in input &&
            (input.runtimeMode === "approval-required" ||
              input.runtimeMode === "auto-accept-edits" ||
              input.runtimeMode === "full-access")
              ? input.runtimeMode
              : "full-access",
          ...(typeof input === "object" &&
          input !== null &&
          "interactionMode" in input &&
          (input.interactionMode === "default" ||
            input.interactionMode === "plan" ||
            input.interactionMode === "auto" ||
            input.interactionMode === "gemini-bypass")
            ? { interactionMode: input.interactionMode }
            : {}),
          ...(typeof input === "object" &&
          input !== null &&
          "cwd" in input &&
          typeof input.cwd === "string"
            ? { cwd: input.cwd }
            : {}),
          ...((inputModelSelection?.model ?? modelSelection.model)
            ? { model: inputModelSelection?.model ?? modelSelection.model }
            : {}),
          ...(inputModelSelection ? { modelSelection: inputModelSelection } : {}),
          threadId,
          ...(typeof input === "object" && input !== null && "maxConcurrentSubagents" in input
            ? { maxConcurrentSubagents: input.maxConcurrentSubagents as number | null }
            : {}),
          ...(typeof input === "object" && input !== null && "codexContextWindowOverride" in input
            ? { codexContextWindowOverride: input.codexContextWindowOverride as number | null }
            : {}),
          // The synthetic current producer records its actual companion nominal
          // request. Legacy migration cases explicitly remove this proof instead
          // of pretending an old context-only session ran the new opening path.
          ...(provider === "codex"
            ? {
                ...(input.codexPostTurnPercent !== undefined
                  ? { codexPostTurnCompactThresholdPercent: input.codexPostTurnPercent }
                  : {}),
                codexAutoCompactTokenLimit:
                  explicitCompactionRequest ?? input.codexContextWindowOverride ?? null,
              }
            : {}),
          resumeCursor: resumeCursor ?? { opaque: `resume-${sessionIndex}` },
          // Exact-generation fixtures represent a native materialization after
          // its admitted first intent, not a stale pre-intent replay snapshot.
          createdAt: configuredSubagentRuntimeId === undefined ? now : "2026-01-01T00:00:02.000Z",
          updatedAt: configuredSubagentRuntimeId === undefined ? now : "2026-01-01T00:00:02.000Z",
        };
        const existingSessionIndex = runtimeSessions.findIndex(
          (candidate) => candidate.threadId === threadId,
        );
        if (existingSessionIndex >= 0) {
          runtimeSessions.splice(existingSessionIndex, 1, session);
        } else {
          runtimeSessions.push(session);
        }
        return session;
      }),
    );
    const sendTurn = vi.fn<ProviderServiceShape["sendTurn"]>((request) => {
      const threadId = request.threadId;
      if (input?.distinctNativeTurns) {
        // Allocate only when this original fake effect actually accepts the
        // request. Reusing a completed root's turn-1 would correctly trigger
        // the production replay fence instead of modeling a later native turn.
        return Effect.sync(() => {
          const index = runtimeSessions.findIndex((session) => session.threadId === threadId);
          const current = runtimeSessions[index];
          if (current === undefined)
            throw new FixturePreparationFailure({
              message: "Cannot accept a synthetic turn without its owned provider session.",
            });
          const turnId = asTurnId(`turn-${nextNativeTurnIndex++}`);
          runtimeSessions.splice(index, 1, { ...current, status: "running", activeTurnId: turnId });
          return { threadId, turnId };
        });
      }
      return Effect.succeed({
        threadId,
        turnId: asTurnId("turn-1"),
      });
    });
    const steerTurn = vi.fn<ProviderServiceShape["steerTurn"]>((_) =>
      Effect.succeed({
        threadId: ThreadId.make("thread-1"),
        turnId: asTurnId("turn-1"),
      }),
    );
    const interruptTurn = vi.fn((_: unknown) => Effect.void);
    const getGoal = vi.fn<NonNullable<ProviderServiceShape["getGoal"]>>(() =>
      Effect.succeed(providerGoal),
    );
    const setGoal = vi.fn<NonNullable<ProviderServiceShape["setGoal"]>>((goalInput) => {
      const objective = goalInput.objective ?? providerGoal?.objective ?? "Test goal";
      const updatedAt = DateTime.formatIso(
        DateTime.makeUnsafe(Date.parse(now) + nextGoalRevision++ * 1_000),
      );
      const nextGoal: ProviderThreadGoal = {
        threadId: goalInput.threadId,
        objective,
        status: goalInput.status ?? providerGoal?.status ?? "active",
        tokenBudget:
          goalInput.tokenBudget === undefined
            ? (providerGoal?.tokenBudget ?? null)
            : goalInput.tokenBudget,
        tokensUsed: providerGoal?.tokensUsed ?? 0,
        timeUsedSeconds: providerGoal?.timeUsedSeconds ?? 0,
        createdAt: providerGoal?.createdAt ?? updatedAt,
        updatedAt,
      };
      providerGoal = nextGoal;
      goalOperations.push("set");
      return Effect.succeed(nextGoal);
    });
    const clearGoal = vi.fn<NonNullable<ProviderServiceShape["clearGoal"]>>(() => {
      providerGoal = null;
      goalOperations.push("clear");
      return Effect.succeed({ cleared: true });
    });
    const respondToRequest = vi.fn<ProviderServiceShape["respondToRequest"]>(() => Effect.void);
    const respondToUserInput = vi.fn<ProviderServiceShape["respondToUserInput"]>(() => Effect.void);
    const snoozeUserInput = vi.fn<ProviderServiceShape["snoozeUserInput"]>(() => Effect.void);
    const listSessions = vi.fn<ProviderServiceShape["listSessions"]>(() =>
      Effect.succeed(runtimeSessions),
    );
    const getBinding = vi.fn((threadId: ThreadId) =>
      Effect.succeed(
        Option.fromNullishOr(
          durableProviderBindings.find((binding) => binding.threadId === threadId),
        ),
      ),
    );
    const stopSession = vi.fn((input: unknown) =>
      Effect.sync(() => {
        const threadId =
          typeof input === "object" && input !== null && "threadId" in input
            ? (input as { threadId?: ThreadId }).threadId
            : undefined;
        if (!threadId) {
          return;
        }
        const index = runtimeSessions.findIndex((session) => session.threadId === threadId);
        if (index >= 0) {
          runtimeSessions.splice(index, 1);
        }
      }),
    );
    const generateThreadTitle = vi.fn<TextGenerationShape["generateThreadTitle"]>((_) =>
      Effect.fail(
        new TextGenerationError({
          operation: "generateThreadTitle",
          detail: "disabled in test harness",
        }),
      ),
    );

    const unsupported = () => Effect.die(new Error("Unsupported provider call in test")) as never;
    const getCapabilities = vi.fn<ProviderServiceShape["getCapabilities"]>((_provider) =>
      Effect.succeed({
        sessionModelSwitch: input?.sessionModelSwitch ?? "in-session",
        liveSteer: input?.liveSteer ?? "unsupported",
        threadGoals: input?.threadGoals ?? "unsupported",
        manualCompaction: input?.manualCompaction ?? "unsupported",
        ...(input?.codexContextWindow === "unknown"
          ? {}
          : { codexContextWindow: input?.codexContextWindow ?? true }),
        ...(input?.codexPostTurnCompaction !== undefined
          ? { codexPostTurnCompaction: input.codexPostTurnCompaction }
          : {}),
        ...(input?.codexContextCompaction === "unknown"
          ? {}
          : { codexContextCompaction: input?.codexContextCompaction ?? true }),
        ...(input?.subagentConcurrency === "unknown"
          ? {}
          : { subagentConcurrency: input?.subagentConcurrency ?? true }),
        ...(input?.subagentPolicyContinuation !== undefined
          ? { subagentPolicyContinuation: input.subagentPolicyContinuation }
          : {}),
        ...(input?.codexPhasedFailedRootRecovery === "unknown"
          ? {}
          : { codexPhasedFailedRootRecovery: input?.codexPhasedFailedRootRecovery ?? true }),
        ...(input?.codexFailedRootRestart === "unknown"
          ? {}
          : { codexFailedRootRestart: input?.codexFailedRootRestart ?? true }),
      }),
    );
    // This synthetic reservation models the private protocol boundaries, not
    // native cryptographic proof: the dedicated adapter tests qualify that.
    let privatePreparation:
      | import("@cafecode/contracts").ProviderFailedRootRecoveryPreparation
      | undefined;
    const prepareFailedRootRecovery = vi.fn<
      NonNullable<ProviderServiceShape["prepareFailedRootRecovery"]>
    >((request) =>
      Effect.sync(() => {
        const expected = request.request.expectedFailedRoot;
        if (!expected) throw new Error("Missing synthetic failed-root identity");
        const index = runtimeSessions.findIndex(
          (session) => session.threadId === request.request.threadId,
        );
        const previous = runtimeSessions[index];
        if (!previous) throw new Error("Missing synthetic failed-owner context");
        const generation = SubagentRuntimeId.make(
          `00000000-0000-4000-8000-${String(nextRecoveryGeneration++).padStart(12, "0")}`,
        );
        const {
          codexRootTurnFailure: _failure,
          activeTurnId: _activeTurnId,
          ...ordinary
        } = previous;
        const replacement = {
          ...ordinary,
          status: "ready" as const,
          subagentRuntimeId: generation,
        };
        runtimeSessions.splice(index, 1, replacement);
        recoveryTransitions.push({ previous, replacement });
        privatePreparation = {
          threadId: request.request.threadId,
          attemptId: request.attemptId,
          requestCommitment: codexFailedRootPreparationCommitment(
            request.attemptId,
            request.request,
          ),
          preparationSequence: request.preparationSequence,
          state: "prepared",
          phase: "prepared",
          providerInstanceId: previous.providerInstanceId!,
          permit: "a".repeat(64),
          recoverySession: {
            previousSubagentRuntimeId: expected.subagentRuntimeId,
            subagentRuntimeId: generation,
            providerThreadId: expected.providerThreadId,
          },
        };
        return privatePreparation;
      }),
    );
    const readFailedRootRecovery = vi.fn<
      NonNullable<ProviderServiceShape["readFailedRootRecovery"]>
    >((request) =>
      Effect.sync(() => {
        if (
          !privatePreparation ||
          privatePreparation.threadId !== request.threadId ||
          privatePreparation.attemptId !== request.attemptId ||
          privatePreparation.requestCommitment !== request.requestCommitment
        )
          throw new Error("Synthetic recovery lookup mismatch");
        return privatePreparation;
      }),
    );
    const cancelFailedRootRecovery = vi.fn<
      NonNullable<ProviderServiceShape["cancelFailedRootRecovery"]>
    >((request) =>
      Effect.sync(() => {
        if (
          privatePreparation &&
          privatePreparation.threadId === request.threadId &&
          privatePreparation.attemptId === request.attemptId &&
          privatePreparation.requestCommitment === request.requestCommitment
        )
          privatePreparation = undefined;
      }),
    );
    const service: ProviderServiceShape = {
      startSession: startSession as ProviderServiceShape["startSession"],
      forkSession: () => unsupported(),
      compactThread,
      discardSessionFork: () => unsupported(),
      prepareFailedRootRecovery,
      readFailedRootRecovery,
      cancelFailedRootRecovery,
      sendTurn: (request) => {
        if (request.expectedFailedRoot?.restartSession !== true) return sendTurn(request);
        const phase = privatePreparation;
        if (
          !phase ||
          phase.state !== "prepared" ||
          !request.preparedFailedRootRecovery ||
          request.preparedFailedRootRecovery.permit !== phase.permit ||
          request.preparedFailedRootRecovery.requestCommitment !== phase.requestCommitment
        )
          return Effect.die("Missing synthetic one-use preparation permit");
        // Consume before running the original fake paid effect, including on
        // unknown acknowledgement, so a second call cannot reuse this permit.
        privatePreparation = {
          threadId: phase.threadId,
          attemptId: phase.attemptId,
          requestCommitment: phase.requestCommitment,
          preparationSequence: phase.preparationSequence,
          state: "consumed",
          phase: "consumed",
        };
        return sendTurn(request).pipe(
          Effect.map((result) => {
            const current = runtimeSessions.find(
              (session) => session.threadId === request.threadId,
            );
            if (
              current?.subagentRuntimeId === phase.recoverySession.subagentRuntimeId &&
              current.status === "ready" &&
              current.activeTurnId === undefined &&
              current.codexRootTurnFailure === undefined &&
              result.threadId === request.threadId
            )
              runtimeSessions.splice(runtimeSessions.indexOf(current), 1, {
                ...current,
                status: "running",
                activeTurnId: result.turnId,
              });
            return { ...result, recoverySession: phase.recoverySession };
          }),
        );
      },
      steerTurn: steerTurn as ProviderServiceShape["steerTurn"],
      interruptTurn: interruptTurn as ProviderServiceShape["interruptTurn"],
      respondToRequest: respondToRequest as ProviderServiceShape["respondToRequest"],
      respondToUserInput: respondToUserInput as ProviderServiceShape["respondToUserInput"],
      snoozeUserInput,
      stopSession: stopSession as ProviderServiceShape["stopSession"],
      quiesceThreadForHardDelete: () => unsupported(),
      restartProviderRuntime: () => unsupported(),
      listSessions,
      ...(input?.isSessionDraining ? { isSessionDraining: input.isSessionDraining } : {}),
      getCapabilities,
      getInstanceInfo: (instanceId) => {
        const raw = String(instanceId);
        if (input?.missingProviderInstanceIds?.has(raw)) {
          return Effect.fail(
            new ProviderAdapterRequestError({
              provider: raw,
              method: "getInstanceInfo",
              detail: `Provider instance '${raw}' is not configured.`,
            }),
          );
        }
        const driverKind = ProviderDriverKind.make(
          raw.startsWith("claude")
            ? "claudeAgent"
            : raw.startsWith("codex")
              ? "codex"
              : raw.startsWith("gemini")
                ? "gemini"
                : raw,
        );
        return Effect.succeed({
          instanceId,
          driverKind,
          displayName: input?.providerDisplayNames?.get(raw),
          enabled: true,
          continuationIdentity: {
            driverKind,
            continuationKey:
              input?.providerContinuationKeys?.get(raw) ??
              (driverKind === ProviderDriverKind.make("codex")
                ? "codex:home:/shared-codex"
                : `${driverKind}:instance:${instanceId}`),
          },
        });
      },
      rollbackConversation: () => unsupported(),
      readSubagentDetail: () => unsupported(),
      getGoal,
      setGoal,
      clearGoal,
      get streamEvents() {
        return Stream.fromPubSub(runtimeEventPubSub);
      },
    };

    const orchestrationLayer = OrchestrationEngineLive.pipe(
      Layer.provide(OrchestrationProjectionSnapshotQueryLive),
      Layer.provide(OrchestrationProjectionPipelineLive),
      Layer.provide(OrchestrationEventStoreLive),
      Layer.provide(OrchestrationCommandReceiptRepositoryLive),
      Layer.provide(RepositoryIdentityResolverTest),
      Layer.provide(SqlitePersistenceTest),
    );
    const providerCommandEngineLayer =
      input?.beforeCodexSteerDeliveryAttemptDispatch === undefined &&
      input?.beforeCodexRootReplacementDispatch === undefined &&
      input?.beforeRuntimeRecoveryAttemptDispatch === undefined &&
      input?.beforeCodexFailedRootDispatch === undefined &&
      input?.beforeCodexRecoveryAcceptedDispatch === undefined &&
      input?.beforeTurnStartFailureDispatch === undefined &&
      input?.beforeTurnConfigurationDispatch === undefined
        ? orchestrationLayer
        : Layer.effect(
            OrchestrationEngineService,
            Effect.map(Effect.service(OrchestrationEngineService), (engine) => ({
              ...engine,
              dispatch: (command: Parameters<typeof engine.dispatch>[0]) =>
                command.type === "thread.session.set" &&
                command.expectedTurnStartIntentSequence !== undefined &&
                input.beforeTurnStartFailureDispatch !== undefined
                  ? input.beforeTurnStartFailureDispatch.pipe(
                      Effect.andThen(engine.dispatch(command)),
                    )
                  : command.type === "thread.session.set" &&
                      command.codexRecoveryAccepted !== undefined &&
                      input.beforeCodexRecoveryAcceptedDispatch !== undefined
                    ? input.beforeCodexRecoveryAcceptedDispatch.pipe(
                        Effect.andThen(engine.dispatch(command)),
                      )
                    : command.type === "thread.session.set" &&
                        command.codexFailedRoot !== undefined &&
                        input.beforeCodexFailedRootDispatch !== undefined
                      ? input.beforeCodexFailedRootDispatch.pipe(
                          Effect.andThen(engine.dispatch(command)),
                        )
                      : command.type === "thread.activity.append" &&
                          command.activity.kind === "provider.turn.configuration" &&
                          input.beforeTurnConfigurationDispatch !== undefined
                        ? input.beforeTurnConfigurationDispatch.pipe(
                            Effect.andThen(engine.dispatch(command)),
                          )
                        : command.type === "thread.activity.append" &&
                            command.activity.kind === "provider.turn.steer.delivery-attempted" &&
                            input.beforeCodexSteerDeliveryAttemptDispatch !== undefined
                          ? input.beforeCodexSteerDeliveryAttemptDispatch!.pipe(
                              Effect.andThen(engine.dispatch(command)),
                            )
                          : command.type === "thread.activity.append" &&
                              command.activity.kind === "runtime.warning" &&
                              (
                                command.activity.payload as
                                  | Readonly<Record<string, unknown>>
                                  | undefined
                              )?.recovery !== undefined &&
                              [
                                "provider-runtime-continuation-attempted",
                                "codex-transient-continuation-attempted",
                                "codex-transient-continuation-resubmit-attempted",
                              ].includes(
                                (command.activity.payload as Readonly<Record<string, unknown>>)
                                  .recovery as string,
                              ) &&
                              input.beforeRuntimeRecoveryAttemptDispatch !== undefined
                            ? input.beforeRuntimeRecoveryAttemptDispatch.pipe(
                                Effect.andThen(engine.dispatch(command)),
                              )
                            : command.type === "thread.session.set" &&
                                command.codexRootReplacement !== undefined &&
                                input.beforeCodexRootReplacementDispatch !== undefined
                              ? input.beforeCodexRootReplacementDispatch.pipe(
                                  Effect.andThen(engine.dispatch(command)),
                                )
                              : engine.dispatch(command),
            })),
          ).pipe(Layer.provide(orchestrationLayer));
    const baseProjectionSnapshotLayer = OrchestrationProjectionSnapshotQueryLive.pipe(
      Layer.provide(RepositoryIdentityResolverTest),
      Layer.provide(SqlitePersistenceTest),
    );
    const projectionSnapshotLayer =
      input?.getCodexSteerAcceptanceEvidence === undefined && input?.beforeProjectRead === undefined
        ? baseProjectionSnapshotLayer
        : Layer.effect(
            ProjectionSnapshotQuery,
            Effect.map(Effect.service(ProjectionSnapshotQuery), (query) => ({
              ...query,
              ...(input.getCodexSteerAcceptanceEvidence !== undefined
                ? { getCodexSteerAcceptanceEvidence: input.getCodexSteerAcceptanceEvidence }
                : {}),
              ...(input.beforeProjectRead !== undefined
                ? {
                    getProjectShellById: (id: ProjectId) =>
                      input.beforeProjectRead!.pipe(
                        Effect.orDie,
                        Effect.andThen(query.getProjectShellById(id)),
                      ),
                  }
                : {}),
            })),
          ).pipe(Layer.provide(baseProjectionSnapshotLayer));
    const layer = ProviderCommandReactorLive.pipe(
      Layer.provideMerge(providerCommandEngineLayer),
      Layer.provideMerge(projectionSnapshotLayer),
      Layer.provideMerge(SqlitePersistenceTest),
      Layer.provideMerge(Layer.succeed(ProviderService, service)),
      Layer.provideMerge(
        Layer.mock(ProviderSessionDirectory)({
          getBinding,
          listBindings: () => Effect.succeed([...durableProviderBindings]),
        }),
      ),
      Layer.provideMerge(
        Layer.mock(TextGeneration, {
          generateThreadTitle,
        }),
      ),
      Layer.provideMerge(
        ServerSettingsService.layerTest({
          ...(input?.textGenerationModelSelection !== undefined
            ? { textGenerationModelSelection: input.textGenerationModelSelection }
            : {}),
          ...(input?.providerInstances !== undefined
            ? { providerInstances: input.providerInstances }
            : {}),
        }),
      ),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), baseDir)),
      Layer.provideMerge(NodeServices.layer),
    );
    const clockLayer =
      input?.testClock === undefined
        ? layer
        : layer.pipe(Layer.provideMerge(Layer.succeed(Clock.Clock, input.testClock)));
    runtime = ManagedRuntime.make(
      input?.logMessages === undefined
        ? clockLayer
        : clockLayer.pipe(
            Layer.provide(
              Logger.layer(
                [
                  Logger.make(({ message }) => {
                    input.logMessages!.push(...(Array.isArray(message) ? message : [message]));
                  }),
                ],
                { mergeWithExisting: false },
              ),
            ),
          ),
    );

    const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
    const sql = await runtime.runPromise(Effect.service(SqlClient.SqlClient));
    const snapshotQuery = await runtime.runPromise(Effect.service(ProjectionSnapshotQuery));
    const reactor = await runtime.runPromise(Effect.service(ProviderCommandReactor));
    const serverSettings = await runtime.runPromise(Effect.service(ServerSettingsService));
    readInstanceSettings = () =>
      // An isolated fixture settings failure is a test defect, not a simulated
      // provider failure. Keep that failure visible rather than widening the
      // synthetic provider service's public error channel or supplying defaults.
      serverSettings.getSettings.pipe(
        Effect.orDie,
        Effect.map((settings) => settings.providerInstances),
      );
    const fixtureScope = await Effect.runPromise(Scope.make("sequential"));
    scope = fixtureScope;
    const startReactor = () => {
      const start = reactor.start().pipe(Scope.provide(scope!));
      // Layer construction logs and later start() logs execute in different
      // fibers. Capture both explicitly when a fixture audits redaction.
      return runtime!.runPromise(
        input?.logMessages === undefined
          ? start
          : start.pipe(
              Effect.provide(
                Logger.layer(
                  [
                    Logger.make(({ message }) => {
                      input.logMessages!.push(...(Array.isArray(message) ? message : [message]));
                    }),
                  ],
                  { mergeWithExisting: false },
                ),
              ),
            ),
      );
    };
    if (input?.startReactor !== false) {
      await startReactor();
    }
    const drain = () => Effect.runPromise(reactor.drain);
    const observerScope = fixtureScope;
    const observerAbort = new AbortController();
    const observerWaits = new Set<Promise<unknown>>();
    const awaitOwnedObserver = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => {
      observerAbort.signal.throwIfAborted();
      const waiting = Effect.runPromise(effect, { signal: observerAbort.signal }).then((value) => {
        observerAbort.signal.throwIfAborted();
        return value;
      });
      observerWaits.add(waiting);
      // Handle either settlement explicitly. A discarded rejecting finally
      // promise would itself create an unhandled failure during retirement.
      void waiting.then(
        () => {
          observerWaits.delete(waiting);
        },
        () => {
          observerWaits.delete(waiting);
        },
      );
      return waiting;
    };
    // These are observation fibers, not provider work. A hard test timeout
    // must interrupt and join them before fixture teardown rather than leave
    // an external Deferred await suspended after the owned runtime closes.
    // Capture this exact scope now; never consult the mutable next-test slot.
    await Effect.runPromise(
      Scope.addFinalizer(
        observerScope,
        Effect.promise(async () => {
          observerAbort.abort();
          await Promise.allSettled([...observerWaits]);
        }),
      ),
    );
    // Bind cleanup to this harness's immutable scope, not the file's mutable
    // current-test slot. The owned observer rejects late registration before
    // any finalizer can be attached to a retired or replacement fixture.
    const addFixtureFinalizer = (finalizer: Effect.Effect<unknown>) =>
      awaitOwnedObserver(Scope.addFinalizer(fixtureScope, finalizer));
    const observeNextProviderTurn = (
      messageId: MessageId,
      options?: { readonly threadId?: ThreadId; readonly opening?: boolean },
    ) => {
      const threadId = options?.threadId ?? ThreadId.make("thread-1");
      const opened = options?.opening
        ? Effect.runSync(Deferred.make<ProviderSession>())
        : undefined;
      const accepted = Effect.runSync(
        Deferred.make<{
          readonly request: Parameters<ProviderServiceShape["sendTurn"]>[0];
          readonly turn: ProviderTurnStartResult;
        }>(),
      );
      // Arm before the durable command. Observe completion of the original
      // fixture effects, not invocation of mocks which can precede settings,
      // materialization, acceptance and detached running projection.
      if (opened !== undefined) {
        const originalStart = startSession.getMockImplementation()!;
        startSession.mockImplementationOnce((requestedThreadId, request) =>
          originalStart(requestedThreadId, request).pipe(
            Effect.tap((session) => Deferred.succeed(opened, session)),
          ),
        );
      }
      const originalSend = sendTurn.getMockImplementation()!;
      sendTurn.mockImplementationOnce((request) =>
        originalSend(request).pipe(
          Effect.tap((turn) => Deferred.succeed(accepted, { request, turn })),
        ),
      );
      return {
        waitForRunning: async (): Promise<ProviderTurnStartResult> => {
          if (opened !== undefined) {
            const session = await awaitOwnedObserver(Deferred.await(opened));
            observerAbort.signal.throwIfAborted();
            expect(session.threadId).toBe(threadId);
          }
          const receipt = await awaitOwnedObserver(Deferred.await(accepted));
          observerAbort.signal.throwIfAborted();
          expect(receipt.request).toMatchObject({ threadId, messageId });
          expect(receipt.turn.threadId).toBe(threadId);
          await waitFor(async () => {
            observerAbort.signal.throwIfAborted();
            const detail = Option.getOrUndefined(
              await awaitOwnedObserver(snapshotQuery.getThreadDetailById(threadId)),
            );
            observerAbort.signal.throwIfAborted();
            return (
              detail?.session?.status === "running" &&
              detail.session.activeTurnId === receipt.turn.turnId &&
              detail.latestTurn?.state === "running" &&
              detail.latestTurn.turnId === receipt.turn.turnId
            );
          });
          observerAbort.signal.throwIfAborted();
          return receipt.turn;
        },
      };
    };
    const markThreadReady = async (
      threadId = ThreadId.make("thread-1"),
      updatedAt = now,
      ownedTurn?: ReturnType<typeof observeNextProviderTurn>,
    ): Promise<void> => {
      // Sequential-turn fixtures must retire only the exact fake provider
      // acceptance whose detached running marker has committed. Publishing
      // ready after mock invocation alone lets that older marker race the
      // next command and incorrectly restore a running session.
      const accepted = ownedTurn === undefined ? undefined : await ownedTurn.waitForRunning();
      if (accepted !== undefined) {
        expect(accepted.threadId).toBe(threadId);
      }
      const snapshot = await Effect.runPromise(snapshotQuery.getSnapshot());
      const thread = snapshot.threads.find((entry) => entry.id === threadId);
      const detail = await Effect.runPromise(snapshotQuery.getThreadDetailById(threadId));
      const contextOverride = Option.getOrUndefined(detail)?.session?.codexContextWindowOverride;
      const compactionRequest = Option.getOrUndefined(detail)?.session?.codexAutoCompactTokenLimit;
      // Retain the exact materialized context witness, not requested metadata,
      // while leaving the existing fixture's other lifecycle fields unchanged.
      const session = thread?.session && {
        ...thread.session,
        ...(contextOverride !== undefined ? { codexContextWindowOverride: contextOverride } : {}),
        ...(compactionRequest !== undefined
          ? { codexAutoCompactTokenLimit: compactionRequest }
          : {}),
      };
      if (!session) {
        throw new Error(`Cannot mark thread '${threadId}' ready without a projected session.`);
      }
      if (input?.distinctNativeTurns && accepted !== undefined) {
        observerAbort.signal.throwIfAborted();
        const index = runtimeSessions.findIndex((entry) => entry.threadId === threadId);
        const native = runtimeSessions[index];
        expect(native).toMatchObject({
          threadId,
          status: "running",
          activeTurnId: accepted.turnId,
        });
        // The exact witnessed root completes natively before its terminal
        // projection; do not leave a live fake owner behind the ready edge.
        const { activeTurnId: _completed, ...idle } = native!;
        runtimeSessions.splice(index, 1, { ...idle, status: "ready", updatedAt });
      }
      await Effect.runPromise(
        engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make(`cmd-session-ready-${crypto.randomUUID()}`),
          threadId,
          session: {
            ...session,
            status: "ready",
            activeTurnId: null,
            lastError: null,
            updatedAt,
          },
          createdAt: updatedAt,
        }),
      );
    };
    const setRunningCodexTurn = async (
      turnId: TurnId,
      updatedAt: string,
      threadId = ThreadId.make("thread-1"),
      runtimeId?: SubagentRuntimeId,
    ): Promise<void> => {
      await Effect.runPromise(
        engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make(`cmd-running-codex-${crypto.randomUUID()}`),
          threadId,
          session: {
            ...(runtimeId ? { subagentRuntimeId: runtimeId } : {}),
            threadId,
            status: "running",
            providerName: "codex",
            providerInstanceId: ProviderInstanceId.make("codex"),
            runtimeMode: "full-access",
            activeTurnId: turnId,
            lastError: null,
            updatedAt,
          },
          createdAt: updatedAt,
        }),
      );
      const session: ProviderSession = {
        ...(runtimeId ? { subagentRuntimeId: runtimeId } : {}),
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        status: "running",
        runtimeMode: "full-access",
        threadId,
        activeTurnId: turnId,
        resumeCursor: { opaque: `resume-${turnId}` },
        createdAt: updatedAt,
        updatedAt,
      };
      const existingIndex = runtimeSessions.findIndex((entry) => entry.threadId === threadId);
      if (existingIndex >= 0) {
        runtimeSessions.splice(existingIndex, 1, session);
      } else {
        runtimeSessions.push(session);
      }
    };

    if (!input?.standalone)
      await Effect.runPromise(
        engine.dispatch({
          type: "project.create",
          commandId: CommandId.make("cmd-project-create"),
          projectId: asProjectId("project-1"),
          title: "Provider Project",
          workspaceRoot: "/tmp/provider-project",
          defaultModelSelection: modelSelection,
          createdAt: now,
        }),
      );
    await Effect.runPromise(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-create"),
        threadId: ThreadId.make("thread-1"),
        projectId: input?.standalone ? null : asProjectId("project-1"),
        title: "Thread",
        modelSelection: modelSelection,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        branch: null,
        worktreePath: null,
        createdAt: now,
      }),
    );

    return {
      engine,
      serverSettings,
      getCapabilities,
      sql,
      readModel: () => Effect.runPromise(snapshotQuery.getSnapshot()),
      readThreadDetail: async (threadId: ThreadId) =>
        Option.getOrUndefined(await Effect.runPromise(snapshotQuery.getThreadDetailById(threadId))),
      getUnsettledCodexSteerIntentEvents: () =>
        Effect.runPromise(snapshotQuery.getUnsettledCodexSteerIntentEvents()),
      getThreadCheckpointContext: (threadId: ThreadId, turnId?: TurnId) =>
        Effect.runPromise(snapshotQuery.getThreadCheckpointContext(threadId, turnId)),
      startSession,
      sendTurn,
      prepareFailedRootRecovery,
      readFailedRootRecovery,
      cancelFailedRootRecovery,
      steerTurn,
      interruptTurn,
      getGoal,
      setGoal,
      clearGoal,
      goalOperations,
      compactThread,
      respondToRequest,
      respondToUserInput,
      snoozeUserInput,
      listSessions,
      getBinding,
      stopSession,
      generateThreadTitle,
      runtimeSessions,
      recoveryTransitions,
      durableProviderBindings,
      stateDir,
      systemPromptPath,
      startReactor,
      drain,
      awaitOwnedObserver,
      addFixtureFinalizer,
      observeNextProviderTurn,
      markThreadReady,
      setRunningCodexTurn,
    };
  }

  it("retires fixture observers without accepting pending work or admitting later observers", async () => {
    const harness = await createHarness({ startReactor: false });
    const fixtureScope = scope!;
    const pending = Effect.runSync(Deferred.make<void>());
    let rejectedBeforeCloseReturned = false;
    let ownedFinalizerRan = false;
    let lateFinalizerRan = false;
    await harness.addFixtureFinalizer(
      Effect.sync(() => {
        ownedFinalizerRan = true;
      }),
    );
    // Install the waiter and both result handlers before retiring this exact
    // fixture. Neither timeout cleanup nor Scope.close may forge acceptance.
    const outcome = harness.awaitOwnedObserver(Deferred.await(pending)).then(
      () => "accepted" as const,
      () => {
        rejectedBeforeCloseReturned = true;
        return "retired" as const;
      },
    );
    await Effect.runPromise(Scope.close(fixtureScope, Exit.void));
    expect(rejectedBeforeCloseReturned).toBe(true);
    expect(await outcome).toBe("retired");
    expect(ownedFinalizerRan).toBe(true);
    expect(Effect.runSync(Deferred.isDone(pending))).toBe(false);
    expect(() =>
      harness.addFixtureFinalizer(
        Effect.sync(() => {
          lateFinalizerRan = true;
        }),
      ),
    ).toThrow();
    expect(lateFinalizerRan).toBe(false);
    let lateObserverExecuted = false;
    expect(() =>
      harness.awaitOwnedObserver(
        Effect.sync(() => {
          lateObserverExecuted = true;
        }),
      ),
    ).toThrow();
    expect(lateObserverExecuted).toBe(false);
    expect(harness.startSession).not.toHaveBeenCalled();
    expect(harness.sendTurn).not.toHaveBeenCalled();
    expect(harness.steerTurn).not.toHaveBeenCalled();
  });

  describe("scheduled follow-up dispatch", () => {
    const threadId = ThreadId.make("thread-1");
    const selection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" };

    async function seed(harness: Awaited<ReturnType<typeof createHarness>>) {
      return Effect.runPromise(
        seedScheduledFollowUp(harness.sql, { threadId, modelSelection: selection }),
      );
    }

    async function readRun(harness: Awaited<ReturnType<typeof createHarness>>, id: string) {
      const [row] = await Effect.runPromise(
        harness.sql<{
          state: string;
          turn_id: string | null;
          attempt_at: string | null;
          error_code: string | null;
        }>`SELECT state, turn_id, attempt_at, error_code FROM scheduled_followup_runs WHERE id = ${id}`,
      );
      return row;
    }

    it.each(["accepted", "lost-ack"] as const)(
      "settles an opted-in active reminder once (%s) without replacing the root",
      async (outcome) => {
        const harness = await createHarness();
        const turnId = asTurnId("turn-1");
        const subagentRuntimeId = SubagentRuntimeId.make("480c8285-cfee-4050-b611-fb7aceb82f91");
        await harness.setRunningCodexTurn(
          turnId,
          "2026-10-04T09:58:00.000Z",
          threadId,
          subagentRuntimeId,
        );
        const steerTarget = {
          turnId,
          subagentRuntimeId,
          provider: ProviderDriverKind.make("codex"),
          providerInstanceId: selection.instanceId,
          runtimeMode: "full-access" as const,
          modelOverride: null,
        };
        const command = await Effect.runPromise(
          seedScheduledFollowUp(harness.sql, { threadId, modelSelection: selection, steerTarget }),
        );
        if (outcome === "lost-ack")
          harness.steerTurn.mockImplementationOnce(() => Effect.die("Synthetic lost reply"));
        await Effect.runPromise(harness.engine.dispatch(command));
        const id = command.scheduledFollowUp!.runId;
        await waitFor(
          async () =>
            (await readRun(harness, id))?.state ===
            (outcome === "accepted" ? "completed" : "unknown"),
        );
        await Effect.runPromise(harness.engine.dispatch(command));
        await harness.drain();
        expect(harness.steerTurn).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            scheduledTarget: steerTarget,
            inputOrigin: "scheduled",
            expectedTurnId: turnId,
            input: command.message.text,
          }),
        );
        expect(harness.sendTurn).not.toHaveBeenCalled();
        expect(harness.stopSession).not.toHaveBeenCalled();
        expect(harness.interruptTurn).not.toHaveBeenCalled();
      },
    );
    it.each(["codex", "claudeAgent", "grok", "gemini"] as const)(
      "submits an authorized %s occurrence once without live-steer fallback",
      async (provider) => {
        const modelSelection = {
          instanceId: ProviderInstanceId.make(provider),
          model: "synthetic-model",
        };
        const harness = await createHarness({ threadModelSelection: modelSelection });
        const command = await Effect.runPromise(
          seedScheduledFollowUp(harness.sql, { threadId, modelSelection }),
        );
        const accepted = Effect.runSync(Deferred.make<void>());
        const originalSend = harness.sendTurn.getMockImplementation()!;
        harness.sendTurn.mockImplementationOnce((request) =>
          originalSend(request).pipe(Effect.tap(() => Deferred.succeed(accepted, undefined))),
        );
        const receipt = await Effect.runPromise(harness.engine.dispatch(command));
        // Preparation includes asynchronous local filesystem work. Observe
        // the mock's actual acceptance boundary instead of requiring full
        // preparation to finish inside the unrelated 2-second polling helper.
        // The enclosing test deadline remains unchanged and still bounds bugs.
        await Effect.runPromise(Deferred.await(accepted));
        await harness.drain();
        const repeated = await Effect.runPromise(harness.engine.dispatch(command));
        await harness.drain();
        expect(repeated.sequence).toBe(receipt.sequence);
        expect(harness.sendTurn).toHaveBeenCalledTimes(1);
        expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
          threadId,
          messageId: command.message.messageId,
          modelSelection,
          interactionMode:
            provider === "gemini" ? "gemini-bypass" : DEFAULT_PROVIDER_INTERACTION_MODE,
          allowActiveTurnSteerFallback: false,
          inputOrigin: "scheduled",
        });
        expect(harness.sendTurn.mock.calls[0]?.[0].deliveryPriority).toBeUndefined();
        expect(harness.steerTurn).not.toHaveBeenCalled();
        expect(await readRun(harness, command.scheduledFollowUp!.runId)).toMatchObject({
          state: "running",
          turn_id: "turn-1",
          attempt_at: expect.any(String),
        });
        expect(harness.generateThreadTitle).not.toHaveBeenCalled();
      },
    );

    it("waits for explicit preparation and acceptance barriers before asserting scheduled delivery", async () => {
      const preparationEntered = Effect.runSync(Deferred.make<void>());
      const releasePreparation = Effect.runSync(Deferred.make<void>());
      const accepted = Effect.runSync(Deferred.make<void>());
      const harness = await createHarness({
        beforeProjectRead: Deferred.succeed(preparationEntered, undefined).pipe(
          Effect.andThen(Deferred.await(releasePreparation)),
        ),
      });
      const command = await seed(harness);
      const originalSend = harness.sendTurn.getMockImplementation()!;
      harness.sendTurn.mockImplementationOnce((request) =>
        originalSend(request).pipe(Effect.tap(() => Deferred.succeed(accepted, undefined))),
      );
      await Effect.runPromise(harness.engine.dispatch(command));
      await Effect.runPromise(Deferred.await(preparationEntered));
      try {
        // An accepted event is not provider acceptance. A deliberately held
        // preparation must retain its unattempted ledger, without a send or
        // implicit steering regardless of how the host schedules this fiber.
        expect(harness.sendTurn).not.toHaveBeenCalled();
        expect(await readRun(harness, command.scheduledFollowUp!.runId)).toMatchObject({
          state: "dispatching",
          attempt_at: null,
        });
      } finally {
        await Effect.runPromise(Deferred.succeed(releasePreparation, undefined));
      }
      await Effect.runPromise(Deferred.await(accepted));
      await harness.drain();
      expect(harness.sendTurn).toHaveBeenCalledTimes(1);
      expect(harness.steerTurn).not.toHaveBeenCalled();
      expect(await readRun(harness, command.scheduledFollowUp!.runId)).toMatchObject({
        state: "running",
        turn_id: "turn-1",
        attempt_at: expect.any(String),
      });
    });

    it.each(["unattempted", "attempted", "paused"] as const)(
      "reconciles a committed %s occurrence when the reactor starts after the original event",
      async (state) => {
        const harness = await createHarness({ startReactor: false });
        const command = await seed(harness);
        const first = await Effect.runPromise(harness.engine.dispatch(command));
        expect(harness.sendTurn).not.toHaveBeenCalled();
        if (state === "attempted") {
          await Effect.runPromise(harness.sql`
            UPDATE scheduled_followup_runs SET attempt_at = '2026-10-04T10:00:01.000Z'
            WHERE id = ${command.scheduledFollowUp!.runId}`);
        } else if (state === "paused") {
          await Effect.runPromise(harness.sql`
            UPDATE scheduled_followups SET state = 'paused', revision = revision + 1
            WHERE id = ${command.scheduledFollowUp!.scheduleId}`);
        }
        // This is a fresh worker/hot subscription with a durable event that
        // predates it, exactly the crash-between-commit-and-enqueue boundary.
        await harness.startReactor();
        await harness.drain();
        const repeated = await Effect.runPromise(harness.engine.dispatch(command));
        await harness.drain();
        expect(repeated.sequence).toBe(first.sequence);
        expect(harness.sendTurn).toHaveBeenCalledTimes(state === "unattempted" ? 1 : 0);
        expect(harness.steerTurn).not.toHaveBeenCalled();
        const run = await readRun(harness, command.scheduledFollowUp!.runId);
        expect(run).toMatchObject(
          state === "unattempted"
            ? { state: "running", turn_id: "turn-1", attempt_at: expect.any(String) }
            : state === "paused"
              ? { state: "skipped", attempt_at: null }
              : { state: "dispatching", attempt_at: "2026-10-04T10:00:01.000Z" },
        );
        if (state === "unattempted") {
          // Startup publishes ready/null for an orphaned start. Its pending
          // projection is disposable, but the immutable occurrence survives.
          // Require an explicit ACK binding even if the placeholder survived
          // due to a fixture clock earlier than the original request.
          const events = await Effect.runPromise(
            harness.engine.readEvents(0).pipe(Stream.runCollect),
          );
          expect(events).toContainEqual(
            expect.objectContaining({
              type: "thread.session-set",
              payload: expect.objectContaining({
                threadId,
                pendingMessageId: command.message.messageId,
                session: expect.objectContaining({ status: "running", activeTurnId: "turn-1" }),
              }),
            }),
          );
          await harness.markThreadReady(threadId, "2026-10-04T10:00:02.000Z");
          await harness.drain();
          const completed = await Effect.runPromise(harness.sql<{
            state: string;
            pending_message_id: string | null;
          }>`SELECT state,pending_message_id FROM projection_turns
             WHERE thread_id = ${threadId} AND turn_id = 'turn-1'`);
          expect(completed).toEqual([
            { state: "completed", pending_message_id: command.message.messageId },
          ]);
          expect(harness.sendTurn).toHaveBeenCalledTimes(1);
        }
      },
    );

    it.each(["transient lock", "persistent lock", "connection failure"] as const)(
      "bounds startup intent reads after a %s without duplicating paid submissions",
      async (failure) => {
        const logMessages: unknown[] = [];
        const harness = await createHarness({ startReactor: false, logMessages });
        const command = await seed(harness);
        const receipt = await Effect.runPromise(harness.engine.dispatch(command));
        const readEvents = harness.engine.readEvents;
        let attempts = 0;
        const spy = vi.spyOn(harness.engine, "readEvents").mockImplementation((sequence, limit) => {
          if (sequence === receipt.sequence - 1) {
            attempts += 1;
            if (failure !== "transient lock" || attempts === 1) {
              return Stream.fail(
                new PersistenceSqlError({
                  operation: "synthetic-startup-read",
                  detail: "synthetic private database detail must not appear in diagnostics",
                  cause: new SqlError.SqlError({
                    reason:
                      failure === "connection failure"
                        ? new SqlError.ConnectionError({
                            operation: "execute",
                            cause: new Error("fixture"),
                          })
                        : new SqlError.LockTimeoutError({
                            operation: "execute",
                            cause: new Error("fixture"),
                          }),
                  }),
                }),
              );
            }
          }
          return readEvents(sequence, limit);
        });
        try {
          await harness.startReactor();
          await harness.drain();
          expect(attempts).toBe(
            failure === "transient lock" ? 2 : failure === "persistent lock" ? 3 : 1,
          );
          expect(harness.sendTurn).toHaveBeenCalledTimes(failure === "transient lock" ? 1 : 0);
          expect(harness.steerTurn).not.toHaveBeenCalled();
          if (failure !== "transient lock") {
            expect(await readRun(harness, command.scheduledFollowUp!.runId)).toMatchObject({
              state: "dispatching",
              attempt_at: null,
            });
            expect(logMessages.join(" ")).toContain(
              "scheduled follow-up startup replay deferred; durable state retained",
            );
            expect(logMessages.join(" ")).not.toContain("synthetic private database detail");
          }
        } finally {
          spy.mockRestore();
        }
      },
    );

    it("keeps scheduled account changes outside the human switch stop path", async () => {
      const harness = await createHarness();
      const command = await seed(harness);
      // A schedule carries an explicit model selection too. Even with a quiet
      // old root, the occurrence cannot authorize stopping its child work.
      // An existing native session needs the same account in the read model.
      // Without that binding the reactor correctly refuses preparation before
      // it can exercise the distinction between a schedule and a direct send.
      const previous = ProviderInstanceId.make("codex-other-account");
      const ready = {
        threadId,
        providerInstanceId: previous,
        status: "ready",
        runtimeMode: "full-access",
        updatedAt: command.createdAt,
      } as const;
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("scheduled-previous-owner"),
          threadId,
          session: { ...ready, providerName: "codex", activeTurnId: null, lastError: null },
          createdAt: command.createdAt,
        }),
      );
      harness.runtimeSessions.push({
        ...ready,
        provider: ProviderDriverKind.make("codex"),
        createdAt: command.createdAt,
      });
      const turn = harness.observeNextProviderTurn(command.message.messageId);
      await Effect.runPromise(harness.engine.dispatch(command));
      await turn.waitForRunning();
      await harness.drain();
      expect(harness.startSession).toHaveBeenCalledTimes(1);
      expect(harness.startSession.mock.calls[0]?.[1].providerInstanceId).toBe(selection.instanceId);
      expect(harness.startSession.mock.calls[0]?.[2]).toBeUndefined();
      expect(harness.stopSession).not.toHaveBeenCalled();
    });

    it("does not submit or restart when live runtime is busy behind an idle projection", async () => {
      const harness = await createHarness();
      const command = await seed(harness);
      harness.runtimeSessions.push({
        threadId,
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: selection.instanceId,
        status: "running",
        runtimeMode: "full-access",
        activeTurnId: asTurnId("native-existing"),
        createdAt: command.createdAt,
        updatedAt: command.createdAt,
      });
      await Effect.runPromise(harness.engine.dispatch(command));
      await waitFor(
        async () => (await readRun(harness, command.scheduledFollowUp!.runId))?.state === "skipped",
      );
      expect(harness.startSession).not.toHaveBeenCalled();
      expect(harness.stopSession).not.toHaveBeenCalled();
      expect(harness.sendTurn).not.toHaveBeenCalled();
      expect(harness.steerTurn).not.toHaveBeenCalled();
    });

    it("a pause during preparation wins before the paid submission CAS", async () => {
      const harness = await createHarness();
      const command = await seed(harness);
      const original = harness.startSession.getMockImplementation()!;
      harness.startSession.mockImplementationOnce((...args) =>
        original(...args).pipe(
          Effect.tap(() =>
            harness.sql`UPDATE scheduled_followups SET state = 'paused', revision = revision + 1
          WHERE id = ${command.scheduledFollowUp!.scheduleId}`.pipe(Effect.orDie),
          ),
        ),
      );
      await Effect.runPromise(harness.engine.dispatch(command));
      await waitFor(
        async () => (await readRun(harness, command.scheduledFollowUp!.runId))?.state === "skipped",
      );
      expect(harness.sendTurn).not.toHaveBeenCalled();
      expect(harness.steerTurn).not.toHaveBeenCalled();
      await harness.drain();
      expect((await harness.readThreadDetail(threadId))?.session?.status).not.toBe("starting");
    });

    it.each(["expiry", "run limit"] as const)(
      "rechecks the owner's %s after preparation before attempting a paid turn",
      async (limit) => {
        const clockScope = await Effect.runPromise(Scope.make());
        testClockScope = clockScope;
        const clock = await Effect.runPromise(TestClock.make().pipe(Scope.provide(clockScope)));
        await Effect.runPromise(
          clock.setTime(Date.parse("2026-10-04T10:00:00.000Z")).pipe(Scope.provide(clockScope)),
        );
        const harness = await createHarness({
          testClock: {
            ...clock,
            adjust: (duration) => clock.adjust(duration).pipe(Scope.provide(clockScope)),
            setTime: (timestamp) => clock.setTime(timestamp).pipe(Scope.provide(clockScope)),
          },
        });
        const command = await seed(harness);
        const scheduleId = command.scheduledFollowUp!.scheduleId;
        await Effect.runPromise(
          harness.sql`UPDATE scheduled_followups
            SET definition_json = json_set(definition_json, '$.endAt', '2026-10-04T10:00:01.000Z', '$.maxRuns', 1)
            WHERE id = ${scheduleId}`,
        );
        const original = harness.startSession.getMockImplementation()!;
        harness.startSession.mockImplementationOnce((...args) =>
          original(...args).pipe(
            Effect.tap(() =>
              limit === "expiry"
                ? clock.adjust("2 seconds").pipe(Scope.provide(clockScope))
                : harness.sql`UPDATE scheduled_followups SET run_count = 1
                    WHERE id = ${scheduleId}`.pipe(Effect.orDie, Effect.asVoid),
            ),
          ),
        );
        await Effect.runPromise(harness.engine.dispatch(command));
        await waitFor(
          async () =>
            (await readRun(harness, command.scheduledFollowUp!.runId))?.state === "skipped",
        );
        await harness.drain();
        expect(harness.startSession).toHaveBeenCalledTimes(1);
        expect(harness.sendTurn).not.toHaveBeenCalled();
        expect(harness.steerTurn).not.toHaveBeenCalled();
        expect(await readRun(harness, command.scheduledFollowUp!.runId)).toMatchObject({
          state: "skipped",
          attempt_at: null,
        });
        const [schedule] = await Effect.runPromise(harness.sql<{ run_count: number }>`
          SELECT run_count FROM scheduled_followups WHERE id = ${scheduleId}`);
        expect(schedule?.run_count).toBe(limit === "expiry" ? 0 : 1);
      },
    );

    it("does not replay an ambiguous provider acceptance and requires attention", async () => {
      const harness = await createHarness();
      const command = await seed(harness);
      harness.sendTurn.mockImplementationOnce(() =>
        Effect.fail(
          new ProviderAdapterRequestError({
            provider: "codex",
            method: "turn/start",
            detail: "Synthetic acknowledgement was lost.",
          }),
        ),
      );
      await Effect.runPromise(harness.engine.dispatch(command));
      await waitFor(
        async () => (await readRun(harness, command.scheduledFollowUp!.runId))?.state === "unknown",
      );
      await Effect.runPromise(harness.engine.dispatch(command));
      await harness.drain();
      expect(harness.sendTurn).toHaveBeenCalledTimes(1);
      expect(harness.steerTurn).not.toHaveBeenCalled();
      const [schedule] = await Effect.runPromise(harness.sql<{ state: string }>`
        SELECT state FROM scheduled_followups WHERE id = ${command.scheduledFollowUp!.scheduleId}`);
      expect(schedule?.state).toBe("needs_attention");
      expect(await readRun(harness, command.scheduledFollowUp!.runId)).toMatchObject({
        state: "unknown",
        error_code: "acceptance-unknown",
        attempt_at: expect.any(String),
      });
    });

    it("never reclassifies another owner's unconfirmed attempt as a skipped occurrence", async () => {
      const harness = await createHarness();
      const command = await seed(harness);
      const attemptedAt = "2026-10-04T10:00:00.500Z";
      const original = harness.startSession.getMockImplementation()!;
      harness.startSession.mockImplementationOnce((...args) =>
        original(...args).pipe(
          Effect.tap(() =>
            harness.sql`UPDATE scheduled_followup_runs SET attempt_at = ${attemptedAt}
          WHERE id = ${command.scheduledFollowUp!.runId}`.pipe(Effect.orDie),
          ),
        ),
      );
      await Effect.runPromise(harness.engine.dispatch(command));
      await waitFor(
        async () => (await readRun(harness, command.scheduledFollowUp!.runId))?.state === "unknown",
      );
      await harness.drain();
      expect(harness.sendTurn).not.toHaveBeenCalled();
      expect(harness.steerTurn).not.toHaveBeenCalled();
      expect(await readRun(harness, command.scheduledFollowUp!.runId)).toMatchObject({
        state: "unknown",
        attempt_at: attemptedAt,
        error_code: "acceptance-unknown",
      });
      const [schedule] = await Effect.runPromise(harness.sql<{ state: string }>`
        SELECT state FROM scheduled_followups WHERE id = ${command.scheduledFollowUp!.scheduleId}`);
      expect(schedule?.state).toBe("needs_attention");
    });

    it("an exact Stop accepted during the provider ACK cannot be reopened by that ACK", async () => {
      const harness = await createHarness();
      const command = await seed(harness);
      harness.sendTurn.mockImplementationOnce(() =>
        harness.engine
          .dispatch({
            type: "thread.session.stop",
            commandId: CommandId.make("scheduled-stop-during-ack"),
            threadId,
            createdAt: "2026-10-04T10:00:01.000Z",
          })
          .pipe(Effect.orDie, Effect.as({ threadId, turnId: asTurnId("accepted-before-stop") })),
      );
      await Effect.runPromise(harness.engine.dispatch(command));
      await waitFor(() => harness.sendTurn.mock.calls.length === 1);
      await harness.drain();
      const thread = await harness.readThreadDetail(threadId);
      expect(thread?.session?.status).not.toBe("running");
      expect(thread?.session?.activeTurnId).toBeNull();
      expect(harness.steerTurn).not.toHaveBeenCalled();
    });
  });

  describe("per-chat subagent process policy", () => {
    const threadId = ThreadId.make("thread-1");
    let sendIndex = 0;
    beforeEach(() => {
      sendIndex = 0;
    });
    function reconfigurationRefusal(
      transport: "local" | "daemon",
      code: "subagent-concurrency-active" | "codex-context-window-active",
    ): ProviderAdapterRequestError {
      if (transport === "local")
        return new ProviderAdapterRequestError({
          provider: "codex",
          method: "session/reconfigure",
          detail: "Synthetic native child woke before final admission.",
          remoteErrorTag: code,
        });
      // Reconstruct the real client-side error: the remote envelope retains
      // the generic adapter tag, while only its finite semantic field proves
      // that native reconfiguration refused without retiring this process.
      const responseError = new ProviderDaemonRpcResponseError(
        "ProviderAdapterRequestError",
        "Synthetic remote reconfiguration refusal.",
        code,
      );
      expect(responseError.remoteErrorTag).toBe("ProviderAdapterRequestError");
      expect(responseError.sessionReconfigurationRefusal).toBe(code);
      const error = toRemoteRequestError("startSession", responseError);
      expect(error).toMatchObject({
        provider: "provider-daemon",
        method: "startSession",
        remoteErrorTag: code,
      });
      expect(error.cause).toBe(responseError);
      return error;
    }
    type SendPhase =
      | "dispatch-start"
      | "dispatch-committed"
      | "ack-wait"
      | "ack-received"
      | "drain-start"
      | "drain-complete"
      | "running-start"
      | "running-complete";

    async function send(
      harness: Awaited<ReturnType<typeof createHarness>>,
      key: string,
      fails = false,
      modelSelection?: ModelSelection,
      failurePreparation?:
        | {
            readonly receipt: Deferred.Deferred<ProviderInstanceId>;
            readonly instanceId: ProviderInstanceId;
          }
        | { readonly refused: Deferred.Deferred<void> },
      observePhase?: (phase: SendPhase) => void,
    ) {
      const sentBefore = harness.sendTurn.mock.calls.length;
      const turnId = asTurnId(`${key}-native-turn`);
      const accepted = Effect.runSync(
        Deferred.make<Parameters<ProviderServiceShape["sendTurn"]>[0]>(),
      );
      // Real native turns have distinct identities. Reusing the harness's
      // default turn-1 would deliberately hit the completed-turn replay fence
      // after the first readiness transition instead of testing replacement.
      // A refused preparation must not leave an unused one-shot ahead of a
      // later permitted send in this same harness. Only a positive case owns
      // an expected successful acknowledgement and its exact request witness.
      if (!fails) {
        harness.sendTurn.mockImplementationOnce((input) =>
          Effect.succeed({
            threadId: input.threadId,
            turnId,
          }).pipe(Effect.tap(() => Deferred.succeed(accepted, input))),
        );
      }
      observePhase?.("dispatch-start");
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(key),
          threadId,
          message: { messageId: asMessageId(key), role: "user", text: "Hello", attachments: [] },
          runtimeMode: "full-access",
          interactionMode: "default",
          ...(modelSelection !== undefined ? { modelSelection } : {}),
          createdAt: DateTime.formatIso(
            DateTime.makeUnsafe(Date.UTC(2026, 0, 1, 0, 0, ++sendIndex * 2 - 1)),
          ),
        }),
      );
      observePhase?.("dispatch-committed");
      // A command receipt commits intent, not asynchronous preparation or the
      // provider effect. The exact successful fake acknowledgement supplies the
      // positive readiness boundary under the unchanged enclosing test budget;
      // the generic two-second failure-activity observer remains unchanged.
      if (fails) {
        if (failurePreparation !== undefined) {
          // The live PubSub subscriber admits work after durable dispatch.
          // Drain alone could see zero outstanding work before that admission.
          // The exact test-owned preparation effect establishes admission;
          // drain then owns its remaining local preparation/refusal writes.
          if ("refused" in failurePreparation) {
            // A native reconfiguration refusal is a completed failed effect,
            // not an invocation or a successful capability observation. Await
            // that exact test-owned failure before draining its admitted work.
            await harness.awaitOwnedObserver(Deferred.await(failurePreparation.refused));
          } else {
            expect(
              await harness.awaitOwnedObserver(Deferred.await(failurePreparation.receipt)),
            ).toBe(failurePreparation.instanceId);
          }
          await harness.drain();
        }
        await waitFor(
          async () =>
            (await harness.readThreadDetail(threadId))?.activities.some(
              (activity) => activity.kind === "provider.turn.start.failed",
            ) === true,
        );
      } else {
        observePhase?.("ack-wait");
        const request = await harness.awaitOwnedObserver(Deferred.await(accepted));
        observePhase?.("ack-received");
        expect(request).toMatchObject({ threadId, messageId: asMessageId(key) });
        expect(harness.sendTurn.mock.calls.length).toBe(sentBefore + 1);
      }
      observePhase?.("drain-start");
      await harness.drain();
      observePhase?.("drain-complete");
      if (!fails) {
        // The provider acknowledgement's presentation write is intentionally
        // detached from delivery. Wait for that exact marker before the test
        // emits its terminal ready edge, so a late ACK cannot reopen the fake
        // idle session after markThreadReady has run.
        observePhase?.("running-start");
        await waitFor(async () => {
          const session = (await harness.readThreadDetail(threadId))?.session;
          return session?.status === "running" && session.activeTurnId === turnId;
        });
        observePhase?.("running-complete");
      }
    }

    function observeFreshFailurePreparation(harness: Awaited<ReturnType<typeof createHarness>>) {
      const receipt = Effect.runSync(Deferred.make<ProviderInstanceId>());
      const original = harness.getCapabilities.getMockImplementation()!;
      // Arm before dispatch and retain the original effect. A mock call is
      // not successful preparation, and a missing capability stays missing.
      harness.getCapabilities.mockImplementationOnce((instanceId) =>
        original(instanceId).pipe(Effect.tap(() => Deferred.succeed(receipt, instanceId))),
      );
      return { receipt, instanceId: ProviderInstanceId.make("codex") };
    }

    function observeNextGoalSetCompletion(harness: Awaited<ReturnType<typeof createHarness>>) {
      const completed = Effect.runSync(Deferred.make<ProviderThreadGoal, ProviderServiceError>());
      const originalSet = harness.setGoal.getMockImplementation()!;
      // Preserve the original result and failure, observing execution rather
      // than mock invocation. Each caller owns its wait through the fixture's
      // abort/join boundary before draining the admitted projection worker.
      harness.setGoal.mockImplementationOnce((request) =>
        originalSet(request).pipe(Effect.onExit((exit) => Deferred.done(completed, exit))),
      );
      return completed;
    }

    async function change(
      harness: Awaited<ReturnType<typeof createHarness>>,
      key: string,
      limits: { codex?: number; claude?: number },
    ) {
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.meta.update",
          commandId: CommandId.make(key),
          threadId,
          subagentLimits: limits,
        }),
      );
      await harness.drain();
    }

    async function accountDefault(
      harness: Awaited<ReturnType<typeof createHarness>>,
      value: number | undefined,
      instanceId = ProviderInstanceId.make("codex"),
    ) {
      const settings = await Effect.runPromise(harness.serverSettings.getSettings);
      const instance = settings.providerInstances[instanceId] ?? {
        driver: ProviderDriverKind.make("codex"),
      };
      const { defaultMaxConcurrentSubagents: _previous, ...retained } = instance;
      await Effect.runPromise(
        harness.serverSettings.updateSettings({
          providerInstances: {
            ...settings.providerInstances,
            [instanceId]: {
              ...retained,
              ...(value !== undefined ? { defaultMaxConcurrentSubagents: value } : {}),
            },
          },
        }),
      );
      await harness.drain();
    }

    it.each([false, "unknown"] as const)(
      "continues identical numeric policy only in the exact existing Codex process with %s native support",
      async (subagentConcurrency) => {
        // A hard timeout does not identify which awaited fixture phase stalled.
        // Retain only bounded, fixed phase names and monotonic elapsed times;
        // never record message bodies, native state, paths or received errors.
        // Register retirement before the first await so a timed-out body cannot
        // append misleading observations while the next case owns the harness.
        const phaseStart = performance.now();
        const phases: { readonly phase: string; readonly elapsedMs: number }[] = [];
        let recording = true;
        const recordPhase = (
          phase:
            | "harness-start"
            | "harness-ready"
            | "policy-committed"
            | `first-send:${SendPhase}`
            | "ready-start"
            | "ready-committed"
            | `follow-up:${SendPhase}`
            | "follow-up-capabilities-resolved",
        ) => {
          if (recording && phases.length < 32)
            phases.push({ phase, elapsedMs: Math.round(performance.now() - phaseStart) });
        };
        onTestFinished(() => {
          recording = false;
        });
        onTestFailed(() => {
          Effect.runSync(Effect.logError("Synthetic Codex policy-continuation phases", phases));
        });
        recordPhase("harness-start");
        const runtimeId = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000016");
        const harness = await createHarness({
          standalone: true,
          subagentRuntimeId: runtimeId,
          subagentPolicyContinuation: true,
        });
        recordPhase("harness-ready");
        await change(harness, "set-original-sixteen", { codex: 16 });
        recordPhase("policy-committed");
        await send(harness, "qualified-original-sixteen", false, undefined, undefined, (phase) =>
          recordPhase(`first-send:${phase}`),
        );
        recordPhase("ready-start");
        await harness.markThreadReady(threadId, "2026-01-01T00:00:02.000Z");
        recordPhase("ready-committed");
        harness.getCapabilities.mockImplementation(() =>
          Effect.succeed({
            sessionModelSwitch: "in-session",
            liveSteer: "supported",
            subagentPolicyContinuation: true,
            ...(subagentConcurrency === "unknown" ? {} : { subagentConcurrency }),
          } as const).pipe(
            Effect.tap(() => Effect.sync(() => recordPhase("follow-up-capabilities-resolved"))),
          ),
        );
        await send(harness, "same-process-follow-up", false, undefined, undefined, (phase) =>
          recordPhase(`follow-up:${phase}`),
        );
        expect(harness.startSession).toHaveBeenCalledTimes(1);
        expect(harness.stopSession).not.toHaveBeenCalled();
        expect(harness.sendTurn.mock.calls[1]?.[0].expectedSubagentPolicySession).toEqual({
          threadId,
          providerInstanceId: ProviderInstanceId.make("codex"),
          subagentRuntimeId: runtimeId,
          maxConcurrentSubagents: 16,
        });
      },
    );

    it.each([
      "legacy owner",
      "missing generation",
      "changed generation",
      "changed policy",
      "cwd replacement",
      "directories replacement",
      "model replacement",
      "runtime replacement",
    ] as const)(
      "keeps optional policy separate from %s with unknown native support",
      async (reason) => {
        const runtimeId = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000016");
        const harness = await createHarness({
          standalone: true,
          subagentRuntimeId: runtimeId,
          subagentPolicyContinuation: true,
        });
        await change(harness, `sixteen-before-${reason}`, { codex: 16 });
        await send(harness, `first-before-${reason}`);
        await harness.markThreadReady(threadId, "2026-01-01T00:00:02.000Z");
        harness.getCapabilities.mockImplementation(() =>
          Effect.succeed({
            sessionModelSwitch: reason === "model replacement" ? "unsupported" : "in-session",
            liveSteer: "supported",
            ...(reason === "legacy owner" ? {} : { subagentPolicyContinuation: true }),
          }),
        );
        const session = harness.runtimeSessions[0]!;
        if (reason === "missing generation")
          harness.runtimeSessions[0] = { ...session, subagentRuntimeId: undefined };
        if (reason === "changed generation")
          harness.runtimeSessions[0] = {
            ...session,
            subagentRuntimeId: SubagentRuntimeId.make("00000000-0000-4000-8000-000000000017"),
          };
        if (reason === "changed policy")
          await change(harness, "different-pending-seventeen", { codex: 17 });
        if (reason === "cwd replacement")
          harness.runtimeSessions[0] = {
            ...session,
            cwd: path.join(session.cwd!, "different-workspace"),
          };
        if (reason === "directories replacement")
          harness.runtimeSessions[0] = {
            ...session,
            additionalDirectories: [path.join(session.cwd!, "different-additional-root")],
          };
        if (reason === "runtime replacement")
          harness.runtimeSessions[0] = { ...session, runtimeMode: "approval-required" };
        await send(
          harness,
          `native-policy-follow-up-${reason}`,
          false,
          reason === "model replacement"
            ? { instanceId: ProviderInstanceId.make("codex"), model: "changed-model" }
            : undefined,
        );
        const unrelatedReplacement = reason.endsWith("replacement");
        expect(harness.startSession).toHaveBeenCalledTimes(unrelatedReplacement ? 2 : 1);
        if (unrelatedReplacement) {
          // Cwd/model/mode changes retain their ordinary replacement owner;
          // an unqualified count must not be injected into that fresh owner.
          expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
            maxConcurrentSubagents: null,
          });
        } else {
          expect(harness.runtimeSessions[0]?.maxConcurrentSubagents).toBe(16);
        }
        expect(harness.sendTurn).toHaveBeenCalledTimes(2);
        if (
          reason === "legacy owner" ||
          reason === "missing generation" ||
          reason === "changed generation"
        )
          expect(harness.sendTurn.mock.calls[1]?.[0].expectedSubagentPolicySession).toBeUndefined();
        if (reason === "changed policy")
          expect(harness.sendTurn.mock.calls[1]?.[0].expectedSubagentPolicySession).toEqual({
            threadId,
            providerInstanceId: ProviderInstanceId.make("codex"),
            subagentRuntimeId: runtimeId,
            maxConcurrentSubagents: 16,
          });
        expect(harness.stopSession).not.toHaveBeenCalled();
      },
    );

    it.each([
      ["direct steer", "accepted"],
      ["direct steer", "no active turn"],
      ["direct steer", "legacy owner"],
      ["direct steer", "changed generation"],
      ["direct steer", "changed policy"],
      ["start routed to steer", "accepted"],
      ["failed start fallback", "accepted"],
      ["failed start fallback", "no active turn"],
    ] as const)(
      "retains the exact existing-process fence for %s (%s) without native recovery",
      async (entrypoint, outcome) => {
        const runtimeId = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000016");
        const harness = await createHarness({
          standalone: true,
          liveSteer: "supported",
          subagentRuntimeId: runtimeId,
          subagentPolicyContinuation: true,
        });
        await change(harness, "sixteen-before-steer", { codex: 16 });
        await send(harness, "first-before-steer");
        const activeTurnId = asTurnId("first-before-steer-native-turn");
        const messageId = asMessageId("fenced-follow-up-steer");
        const unknownCapabilities = () =>
          Effect.succeed({
            sessionModelSwitch: "in-session" as const,
            liveSteer: "supported" as const,
            ...(outcome === "legacy owner" ? {} : { subagentPolicyContinuation: true }),
          });
        const native = harness.runtimeSessions[0]!;
        if (outcome === "changed policy")
          await change(harness, "pending-steer-seventeen", { codex: 17 });
        if (entrypoint !== "direct steer")
          await harness.markThreadReady(threadId, "2026-01-01T00:00:02.000Z");
        if (entrypoint === "failed start fallback") {
          // Preparation initially has qualified native support. A real active
          // turn race can be observed only by the attempted start, after which
          // the independent version probe is unknown. Its steer fallback must
          // gain the same exact-process fence instead of borrowing recovery.
          harness.sendTurn.mockImplementationOnce(() =>
            Effect.suspend(() => {
              harness.getCapabilities.mockImplementation(unknownCapabilities);
              harness.runtimeSessions[0] = { ...native, status: "running", activeTurnId };
              return Effect.fail(
                new ProviderAdapterRequestError({
                  provider: "codex",
                  method: "turn/start",
                  detail: `Cannot start a new Codex turn while active turn '${activeTurnId}' is running.`,
                }),
              );
            }),
          );
        } else {
          harness.getCapabilities.mockImplementation(unknownCapabilities);
          harness.runtimeSessions[0] = {
            ...native,
            status: "running",
            activeTurnId,
            ...(outcome === "changed generation"
              ? {
                  subagentRuntimeId: SubagentRuntimeId.make("00000000-0000-4000-8000-000000000017"),
                }
              : {}),
          };
        }
        const acceptedSteer = Effect.runSync(
          Deferred.make<{
            readonly request: Parameters<ProviderServiceShape["steerTurn"]>[0];
            readonly turn: ProviderTurnStartResult;
          }>(),
        );
        const refusedSteer = Effect.runSync(
          Deferred.make<{
            readonly request: Parameters<ProviderServiceShape["steerTurn"]>[0];
            readonly error: ProviderAdapterRequestError;
          }>(),
        );
        harness.steerTurn.mockImplementation((input) =>
          outcome === "no active turn"
            ? Effect.fail(
                new ProviderAdapterRequestError({
                  provider: "codex",
                  method: "turn/steer",
                  detail: "no active turn to steer",
                }),
              ).pipe(
                Effect.tapError((error) =>
                  Deferred.succeed(refusedSteer, { request: input, error }),
                ),
              )
            : Effect.succeed({ threadId, turnId: input.expectedTurnId }).pipe(
                Effect.tap((turn) => Deferred.succeed(acceptedSteer, { request: input, turn })),
              ),
        );
        const commonCommand = {
          commandId: CommandId.make(`fenced-${entrypoint}-${outcome}`),
          threadId,
          message: {
            messageId,
            role: "user" as const,
            text: "Synthetic exact-process follow-up",
            attachments: [],
          },
          createdAt: "2026-01-01T00:00:03.000Z",
        };
        await Effect.runPromise(
          harness.engine.dispatch(
            entrypoint === "direct steer"
              ? { ...commonCommand, type: "thread.turn.steer" }
              : {
                  ...commonCommand,
                  type: "thread.turn.start",
                  runtimeMode: "full-access",
                  interactionMode: "default",
                },
          ),
        );
        const refused = outcome === "no active turn";
        if (outcome === "no active turn") {
          // This refusal occurs inside the actual fake steer effect, which
          // may run after the outer worker drains. Observe its unchanged
          // failure before the projection poll; pre-steer owner refusals must
          // never wait for a provider operation they intentionally do not reach.
          const receipt = await harness.awaitOwnedObserver(Deferred.await(refusedSteer));
          expect(receipt.request).toMatchObject({
            threadId,
            messageId,
            expectedTurnId: activeTurnId,
            expectedSubagentPolicySession: {
              threadId,
              providerInstanceId: ProviderInstanceId.make("codex"),
              subagentRuntimeId: runtimeId,
              maxConcurrentSubagents: 16,
            },
          });
          expect(receipt.error).toBeInstanceOf(ProviderAdapterRequestError);
          expect(receipt.error).toMatchObject({
            provider: "codex",
            method: "turn/steer",
            detail: "no active turn to steer",
          });
        }
        if (!refused) {
          // Durable dispatch does not complete the detached failed-start/steer
          // path. Observe its actual successful fake effect before starting
          // the unchanged acceptance-projection poll; invocation alone cannot
          // attest the exact process fence or successful provider acceptance.
          const receipt = await harness.awaitOwnedObserver(Deferred.await(acceptedSteer));
          expect(receipt.request).toMatchObject({
            threadId,
            messageId,
            expectedTurnId: activeTurnId,
            ...(outcome === "legacy owner" || outcome === "changed generation"
              ? {}
              : {
                  expectedSubagentPolicySession: {
                    threadId,
                    providerInstanceId: ProviderInstanceId.make("codex"),
                    subagentRuntimeId: runtimeId,
                    maxConcurrentSubagents: 16,
                  },
                }),
          });
          if (outcome === "legacy owner" || outcome === "changed generation")
            expect(receipt.request.expectedSubagentPolicySession).toBeUndefined();
          expect(receipt.turn).toEqual({ threadId, turnId: activeTurnId });
        }
        await waitFor(async () => {
          const detail = await harness.readThreadDetail(threadId);
          return (
            detail?.activities.some((activity) =>
              refused
                ? activity.kind ===
                  (entrypoint === "direct steer"
                    ? "provider.turn.steer.failed"
                    : "provider.turn.start.failed")
                : activity.kind === "provider.turn.steer.accepted" &&
                  (activity.payload as Readonly<Record<string, unknown>> | undefined)?.messageId ===
                    messageId,
            ) === true
          );
        });
        await harness.drain();
        expect(harness.startSession).toHaveBeenCalledTimes(1);
        expect(harness.stopSession).not.toHaveBeenCalled();
        expect(harness.sendTurn).toHaveBeenCalledTimes(
          entrypoint === "failed start fallback" ? 2 : 1,
        );
        expect(harness.steerTurn).toHaveBeenCalledTimes(1);
        if (outcome !== "legacy owner" && outcome !== "changed generation")
          expect(harness.steerTurn.mock.calls[0]?.[0].expectedSubagentPolicySession).toEqual({
            threadId,
            providerInstanceId: ProviderInstanceId.make("codex"),
            subagentRuntimeId: runtimeId,
            maxConcurrentSubagents: 16,
          });
        const detail = await harness.readThreadDetail(threadId);
        expect(detail?.messages.some((message) => message.id === messageId)).toBe(true);
        if (outcome === "changed policy") {
          await waitFor(
            async () =>
              (await harness.readThreadDetail(threadId))?.activities.some(
                (activity) =>
                  activity.kind === "provider.subagent-limit.not-applied" &&
                  (activity.payload as Readonly<Record<string, unknown>> | undefined)?.messageId ===
                    messageId,
              ) === true,
          );
          const [intent] = await Effect.runPromise(harness.sql<{ readonly sequence: number }>`
            SELECT sequence FROM orchestration_events
            WHERE command_id = ${commonCommand.commandId} AND event_type = 'thread.turn-steer-requested'
          `);
          const warning = (await harness.readThreadDetail(threadId))?.activities.find(
            (activity) => activity.kind === "provider.subagent-limit.not-applied",
          );
          expect(warning?.payload).toEqual({
            version: 1,
            reason: "support-unconfirmed",
            fallback: "current-provider-policy",
            requestedLimit: 17,
            messageId,
            intentSequence: intent!.sequence,
          });
          expect(harness.runtimeSessions[0]?.maxConcurrentSubagents).toBe(16);
          expect((await harness.readThreadDetail(threadId))?.subagentLimits).toEqual({ codex: 17 });
        }
        expect(
          detail?.activities.some(
            (activity) =>
              activity.kind === "runtime.warning" &&
              (activity.payload as Readonly<Record<string, unknown>> | undefined)?.recovery ===
                "turn-start-after-no-active-turn",
          ),
        ).toBe(false);
      },
    );

    it.each(["known inherited", "unknown legacy"] as const)(
      "inherits an edited account default for an existing chat with %s process evidence on its next idle send",
      async (evidence) => {
        const harness = await createHarness({ standalone: true });
        await send(harness, "before-account-default");
        await harness.markThreadReady(threadId, "2026-01-01T00:00:02.000Z");
        expect(harness.runtimeSessions[0]?.maxConcurrentSubagents).toBeNull();
        if (evidence === "unknown legacy") {
          // Simulate a retained pre-policy process record without inventing a
          // native default. The projected session may know null, but final
          // reconciliation must consume the authoritative runtime inventory.
          const { maxConcurrentSubagents: _old, ...legacy } = harness.runtimeSessions[0]!;
          harness.runtimeSessions[0] = legacy;
          expect(harness.runtimeSessions[0]).not.toHaveProperty("maxConcurrentSubagents");
        }
        await accountDefault(harness, 15);
        expect(harness.startSession).toHaveBeenCalledTimes(1);
        expect(harness.stopSession).not.toHaveBeenCalled();
        expect((await harness.readThreadDetail(threadId))?.subagentLimits).toBeUndefined();
        await send(harness, "after-account-default");
        expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
          providerInstanceId: "codex",
          maxConcurrentSubagents: 15,
          requireIdleForSubagentLimitChange: true,
        });
        expect(harness.runtimeSessions[0]?.maxConcurrentSubagents).toBe(15);
        // Inheritance remains live. It must not become a durable per-chat
        // numeric override that would silently mask later account edits.
        expect((await harness.readThreadDetail(threadId))?.subagentLimits).toBeUndefined();
      },
    );

    it("keeps an explicit chat override above account edits and clearing restores current account inheritance", async () => {
      const harness = await createHarness({ standalone: true });
      await accountDefault(harness, 15);
      await change(harness, "explicit-limit-nine", { codex: 9, claude: 8 });
      await send(harness, "explicit-account-override");
      expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({ maxConcurrentSubagents: 9 });
      await harness.markThreadReady(threadId, "2026-01-01T00:00:02.000Z");
      await accountDefault(harness, 20);
      await send(harness, "account-edit-override-retained");
      expect(harness.startSession).toHaveBeenCalledTimes(1);
      expect(harness.runtimeSessions[0]?.maxConcurrentSubagents).toBe(9);
      expect((await harness.readThreadDetail(threadId))?.subagentLimits).toEqual({
        codex: 9,
        claude: 8,
      });
      await harness.markThreadReady(threadId, "2026-01-01T00:00:04.000Z");
      // Remove only Codex's override. Claude's independent policy survives.
      await change(harness, "reset-codex-to-account", { claude: 8 });
      await send(harness, "reset-account-inheritance");
      expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
        maxConcurrentSubagents: 20,
        requireIdleForSubagentLimitChange: true,
      });
      expect((await harness.readThreadDetail(threadId))?.subagentLimits).toEqual({ claude: 8 });
    });

    it("clearing an inherited account default explicitly restores native inheritance on the next idle send", async () => {
      const harness = await createHarness({ standalone: true });
      await accountDefault(harness, 15);
      await send(harness, "initial-inherited-account");
      await harness.markThreadReady(threadId, "2026-01-01T00:00:02.000Z");
      await accountDefault(harness, undefined);
      expect(harness.startSession).toHaveBeenCalledTimes(1);
      await send(harness, "cleared-inherited-account");
      expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
        maxConcurrentSubagents: null,
        requireIdleForSubagentLimitChange: true,
      });
      expect(harness.runtimeSessions[0]?.maxConcurrentSubagents).toBeNull();
      expect((await harness.readThreadDetail(threadId))?.subagentLimits).toBeUndefined();
    });

    it.each(["local", "daemon"] as const)(
      "keeps an account default pending after a %s native child-wake refusal without retiring or replaying work",
      async (transport) => {
        const runtimeId = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000028");
        const harness = await createHarness({ standalone: true, subagentRuntimeId: runtimeId });
        await accountDefault(harness, 15);
        await send(harness, "account-before-child-wake");
        await harness.markThreadReady(threadId, "2026-01-01T00:00:02.000Z");
        await accountDefault(harness, 20);
        const retained = harness.runtimeSessions[0]!;
        const error = reconfigurationRefusal(transport, "subagent-concurrency-active");
        harness.startSession.mockImplementationOnce(() => Effect.fail(error));
        await send(harness, "account-child-woke-send");
        expect(harness.startSession).toHaveBeenCalledTimes(2);
        expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
          providerInstanceId: "codex",
          maxConcurrentSubagents: 20,
          requireIdleForSubagentLimitChange: true,
        });
        expect(harness.runtimeSessions).toHaveLength(1);
        expect(harness.runtimeSessions[0]).toBe(retained);
        expect(harness.runtimeSessions[0]?.subagentRuntimeId).toBe(runtimeId);
        expect(harness.runtimeSessions[0]?.maxConcurrentSubagents).toBe(15);
        expect(harness.sendTurn).toHaveBeenCalledTimes(2);
        expect(harness.stopSession).not.toHaveBeenCalled();
        expect(harness.interruptTurn).not.toHaveBeenCalled();
        expect((await harness.readThreadDetail(threadId))?.subagentLimits).toBeUndefined();
        expect(
          (await Effect.runPromise(harness.serverSettings.getSettings)).providerInstances[
            ProviderInstanceId.make("codex")
          ]?.defaultMaxConcurrentSubagents,
        ).toBe(20);
        await harness.markThreadReady(threadId, "2026-01-01T00:00:04.000Z");
        await send(harness, "account-child-idle-send");
        expect(harness.startSession.mock.calls[2]?.[1]).toMatchObject({
          maxConcurrentSubagents: 20,
          requireIdleForSubagentLimitChange: true,
        });
        expect(harness.runtimeSessions[0]?.maxConcurrentSubagents).toBe(20);
        expect(harness.startSession).toHaveBeenCalledTimes(3);
        expect(harness.sendTurn).toHaveBeenCalledTimes(3);
        expect(harness.stopSession).not.toHaveBeenCalled();
        expect(harness.interruptTurn).not.toHaveBeenCalled();
      },
    );

    it.each([
      ["mixed model", "subagent-concurrency-active"],
      ["mixed model", "codex-context-window-active"],
      ["missing semantic", undefined],
      ["unknown semantic", undefined],
      ["unknown error", undefined],
    ] as const)("does not retain policy for a %s remote refusal (%s)", async (scenario, code) => {
      const runtimeId = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000029");
      const harness = await createHarness({
        standalone: true,
        subagentRuntimeId: runtimeId,
        sessionModelSwitch: "unsupported",
      });
      await accountDefault(harness, 15);
      await send(harness, "remote-refusal-before-change");
      await harness.markThreadReady(threadId, "2026-01-01T00:00:02.000Z");
      await accountDefault(harness, 20);
      const retained = harness.runtimeSessions[0]!;
      const remoteErrorTag =
        scenario === "unknown error" ? "SyntheticUnknownRefusal" : "ProviderAdapterRequestError";
      const responseError = new ProviderDaemonRpcResponseError(
        remoteErrorTag,
        // Matching prose is deliberately not semantic admission evidence.
        "Synthetic subagent-concurrency-active and codex-context-window-active refusal.",
        code,
      );
      if (scenario === "unknown semantic")
        // An unsupported own scalar on this exact synthetic received error
        // must fail the client's finite schema gate, not become a new reason
        // for the reactor to send with retained policy. No accessor executes.
        Object.defineProperty(responseError, "sessionReconfigurationRefusal", {
          value: "synthetic-unsupported-policy-active",
          enumerable: true,
        });
      expect(responseError.remoteErrorTag).toBe(remoteErrorTag);
      expect(responseError.sessionReconfigurationRefusal).toBe(
        scenario === "unknown semantic" ? "synthetic-unsupported-policy-active" : code,
      );
      const error = toRemoteRequestError("startSession", responseError);
      expect(error.remoteErrorTag).toBe(code ?? remoteErrorTag);
      expect(error.cause).toBe(responseError);
      const refused = Effect.runSync(Deferred.make<void>());
      harness.startSession.mockImplementationOnce(() =>
        Effect.fail(error).pipe(Effect.tapError(() => Deferred.succeed(refused, undefined))),
      );
      const replacement =
        scenario === "mixed model"
          ? createModelSelection(ProviderInstanceId.make("codex"), "synthetic-replacement-model")
          : undefined;
      await send(harness, "remote-refusal-no-fallback", true, replacement, { refused });
      expect(harness.startSession).toHaveBeenCalledTimes(2);
      expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
        maxConcurrentSubagents: 20,
        requireIdleForSubagentLimitChange: true,
        ...(replacement ? { modelSelection: replacement } : {}),
      });
      expect(harness.runtimeSessions).toHaveLength(1);
      expect(harness.runtimeSessions[0]).toBe(retained);
      expect(harness.runtimeSessions[0]?.subagentRuntimeId).toBe(runtimeId);
      expect(harness.runtimeSessions[0]?.maxConcurrentSubagents).toBe(15);
      expect(harness.sendTurn).toHaveBeenCalledTimes(1);
      expect(harness.steerTurn).not.toHaveBeenCalled();
      expect(harness.stopSession).not.toHaveBeenCalled();
      expect(harness.interruptTurn).not.toHaveBeenCalled();
      expect(
        (await Effect.runPromise(harness.serverSettings.getSettings)).providerInstances[
          ProviderInstanceId.make("codex")
        ]?.defaultMaxConcurrentSubagents,
      ).toBe(20);
      expect((await harness.readThreadDetail(threadId))?.subagentLimits).toBeUndefined();
    });

    it("does not alter active root work on account save and applies the newest preference only after native idle", async () => {
      const harness = await createHarness({ standalone: true });
      await send(harness, "active-before-account-edit");
      const current = harness.runtimeSessions[0]!;
      harness.runtimeSessions[0] = {
        ...current,
        status: "running",
        activeTurnId: asTurnId("active-before-account-edit-native-turn"),
      };
      await accountDefault(harness, 15);
      await accountDefault(harness, 20);
      expect(harness.startSession).toHaveBeenCalledTimes(1);
      expect(harness.stopSession).not.toHaveBeenCalled();
      expect(harness.runtimeSessions[0]).toMatchObject({
        status: "running",
        activeTurnId: "active-before-account-edit-native-turn",
        maxConcurrentSubagents: null,
      });
      expect(harness.sendTurn).toHaveBeenCalledTimes(1);
      await harness.markThreadReady(threadId, "2026-01-01T00:00:02.000Z");
      // The synthetic provider separately observes native idle. Merely marking
      // the renderer/projection ready cannot grant replacement authority.
      const { activeTurnId: _completed, ...idle } = harness.runtimeSessions[0]!;
      harness.runtimeSessions[0] = { ...idle, status: "ready" };
      await send(harness, "idle-after-account-edit");
      expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
        maxConcurrentSubagents: 20,
        requireIdleForSubagentLimitChange: true,
      });
      expect(harness.sendTurn).toHaveBeenCalledTimes(2);
      expect(harness.stopSession).not.toHaveBeenCalled();
    });

    it("selects only the exact requested account default and does not borrow a sibling account's limit", async () => {
      const account = ProviderInstanceId.make("codex-inherited-account");
      const harness = await createHarness({
        standalone: true,
        threadModelSelection: { instanceId: account, model: "synthetic-model" },
        providerInstances: {
          [account]: {
            driver: ProviderDriverKind.make("codex"),
            defaultMaxConcurrentSubagents: 15,
          },
          [ProviderInstanceId.make("codex-sibling")]: {
            driver: ProviderDriverKind.make("codex"),
            defaultMaxConcurrentSubagents: 3,
          },
        },
      });
      await send(harness, "exact-account-default");
      expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
        providerInstanceId: account,
        maxConcurrentSubagents: 15,
      });
      expect((await harness.readThreadDetail(threadId))?.subagentLimits).toBeUndefined();
      await harness.markThreadReady(threadId, "2026-01-01T00:00:02.000Z");
      await send(harness, "exact-sibling-account-default", false, {
        instanceId: ProviderInstanceId.make("codex-sibling"),
        model: "synthetic-model",
      });
      expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
        providerInstanceId: "codex-sibling",
        maxConcurrentSubagents: 3,
      });
      expect((await harness.readThreadDetail(threadId))?.subagentLimits).toBeUndefined();
    });

    it.each([
      ["chat", false],
      ["chat", "unknown"],
      ["account", false],
      ["account", "unknown"],
    ] as const)(
      "starts with current native policy and a correlated warning for %s intent when support is %s",
      async (source, subagentConcurrency) => {
        const harness = await createHarness({
          standalone: true,
          subagentConcurrency,
          providerInstances: {
            [ProviderInstanceId.make("codex")]: {
              driver: ProviderDriverKind.make("codex"),
              // An explicit null must also suppress this older Cafe-owned
              // default rather than accidentally reintroducing native policy.
              config: { maxConcurrentSubagents: 6 },
            },
          },
        });
        if (source === "chat") await change(harness, "unsupported-chat-policy", { codex: 15 });
        else await accountDefault(harness, 15);
        const key = `unsupported-${source}-${subagentConcurrency}`;
        await send(harness, key);
        // Observe the durable warning separately from inference acceptance:
        // its presentation write is detached and grants no delivery authority.
        await waitFor(
          async () =>
            (await harness.readThreadDetail(threadId))?.activities.some(
              (activity) => activity.kind === "provider.subagent-limit.not-applied",
            ) === true,
        );
        const [intent] = await Effect.runPromise(harness.sql<{ readonly sequence: number }>`
          SELECT sequence FROM orchestration_events
          WHERE command_id = ${key} AND event_type = 'thread.turn-start-requested'
        `);
        expect(intent?.sequence).toBeGreaterThan(0);
        const detail = await harness.readThreadDetail(threadId);
        const warnings = detail!.activities.filter(
          (activity) => activity.kind === "provider.subagent-limit.not-applied",
        );
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toMatchObject({
          tone: "info",
          turnId: null,
          payload: {
            version: 1,
            reason: "support-unconfirmed",
            fallback: "current-provider-policy",
            requestedLimit: 15,
            messageId: asMessageId(key),
            intentSequence: intent!.sequence,
          },
        });
        expect(harness.startSession).toHaveBeenCalledTimes(1);
        expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
          maxConcurrentSubagents: null,
        });
        expect(
          harness.startSession.mock.calls[0]?.[1].requireIdleForSubagentLimitChange,
        ).toBeUndefined();
        expect(harness.sendTurn).toHaveBeenCalledTimes(1);
        expect(harness.stopSession).not.toHaveBeenCalled();
        expect(harness.runtimeSessions[0]?.maxConcurrentSubagents).toBeNull();
        expect(detail?.subagentLimits).toEqual(source === "chat" ? { codex: 15 } : undefined);
        expect(
          (await Effect.runPromise(harness.serverSettings.getSettings)).providerInstances[
            ProviderInstanceId.make("codex")
          ],
        ).toMatchObject({
          ...(source === "account" ? { defaultMaxConcurrentSubagents: 15 } : {}),
          config: { maxConcurrentSubagents: 6 },
        });
        expect(
          detail?.activities.some((activity) => activity.kind === "provider.turn.start.failed"),
        ).toBe(false);
      },
    );

    it("does not borrow account or legacy numeric policy across a settings/registry driver transition", async () => {
      const account = ProviderInstanceId.make("codex-transition-account");
      const harness = await createHarness({
        standalone: true,
        threadModelSelection: { instanceId: account, model: "synthetic-model" },
        providerInstances: {
          [account]: {
            // The fixture registry still resolves this exact account as Codex
            // while its newly saved envelope belongs to Claude. Neither the
            // new default nor its config may authorize Codex numeric policy.
            driver: ProviderDriverKind.make("claudeAgent"),
            defaultMaxConcurrentSubagents: 15,
            config: { maxConcurrentSubagents: 6 },
          },
        },
      });
      await send(harness, "driver-transition-no-numeric-borrowing");
      expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
        provider: "codex",
        providerInstanceId: account,
        maxConcurrentSubagents: null,
      });
      expect((await harness.readThreadDetail(threadId))?.subagentLimits).toBeUndefined();
    });

    it("does not classify another driver's same-ID native policy as a concurrency-only replacement", async () => {
      const harness = await createHarness({ standalone: true, sessionModelSwitch: "unsupported" });
      await send(harness, "before-native-driver-transition");
      await harness.markThreadReady(threadId, "2026-01-01T00:00:02.000Z");
      harness.runtimeSessions[0] = {
        ...harness.runtimeSessions[0]!,
        provider: ProviderDriverKind.make("claudeAgent"),
        maxConcurrentSubagents: 9,
      };
      await accountDefault(harness, 15);
      // A normal unsupported-model change already requires materialization.
      // Its request may use the selected Codex account's intent, but the old
      // Claude process's numeric evidence cannot add Codex's limit-only guard
      // or qualify the special child-wake refusal as a safe continuation.
      await send(harness, "native-driver-transition-model-change", false, {
        instanceId: ProviderInstanceId.make("codex"),
        model: "synthetic-changed-model",
      });
      expect(harness.startSession).toHaveBeenCalledTimes(2);
      const replacement = harness.startSession.mock.calls[1]?.[1];
      expect(replacement).toMatchObject({
        provider: "codex",
        providerInstanceId: "codex",
        maxConcurrentSubagents: 15,
        modelSelection: { model: "synthetic-changed-model" },
      });
      expect(replacement).not.toHaveProperty("requireIdleForSubagentLimitChange");
      expect(replacement).not.toHaveProperty("resumeCursor");
      expect(harness.sendTurn).toHaveBeenCalledTimes(2);
      expect(harness.stopSession).not.toHaveBeenCalled();
    });

    it.each([true, false, "unknown"] as const)(
      "keeps goal set/replace/clear usable with %s concurrency support without applying a pending account default",
      async (subagentConcurrency) => {
        const harness = await createHarness({
          standalone: true,
          threadGoals: "supported",
          subagentConcurrency,
        });
        await send(harness, "before-control-only-account-edit");
        await harness.markThreadReady(threadId, "2026-01-01T00:00:02.000Z");
        await accountDefault(harness, 15);
        const firstSetCompleted = observeNextGoalSetCompletion(harness);
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.goal.set",
            commandId: CommandId.make("pending-account-goal-set"),
            threadId,
            objective: "Synthetic control-only goal",
            status: "active",
            expectedUpdatedAt: null,
            createdAt: "2026-01-01T00:00:03.000Z",
          }),
        );
        expect(await harness.awaitOwnedObserver(Deferred.await(firstSetCompleted))).toMatchObject({
          threadId,
          objective: "Synthetic control-only goal",
        });
        // Completion proves worker admission; drain then owns its synchronized
        // goal projection before the unchanged two-second state observer.
        await harness.drain();
        await waitFor(
          async () =>
            (await harness.readThreadDetail(threadId))?.goal?.objective ===
            "Synthetic control-only goal",
        );
        await harness.drain();
        const firstGoal = (await harness.readThreadDetail(threadId))!.goal!;
        // Replacement reaches the same set effect only after its original
        // ordered clear. Retain that order and observe the replacement's own
        // completion rather than reusing the first update's receipt.
        const replacementSetCompleted = observeNextGoalSetCompletion(harness);
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.goal.set",
            commandId: CommandId.make("pending-account-goal-replace"),
            threadId,
            objective: "Synthetic replacement goal",
            replaceExisting: true,
            expectedUpdatedAt: firstGoal.updatedAt,
            createdAt: "2026-01-01T00:00:04.000Z",
          }),
        );
        expect(
          await harness.awaitOwnedObserver(Deferred.await(replacementSetCompleted)),
        ).toMatchObject({ threadId, objective: "Synthetic replacement goal" });
        await harness.drain();
        await waitFor(
          async () =>
            (await harness.readThreadDetail(threadId))?.goal?.objective ===
            "Synthetic replacement goal",
        );
        await harness.drain();
        const replacement = (await harness.readThreadDetail(threadId))!.goal!;
        const clearEntered = Effect.runSync(Deferred.make<void>());
        const releaseClear = Effect.runSync(Deferred.make<void>());
        const clearCompleted = Effect.runSync(Deferred.make<void, ProviderServiceError>());
        const originalClear = harness.clearGoal.getMockImplementation()!;
        const clearsBefore = harness.clearGoal.mock.calls.length;
        // Register the owned gate's release before dispatch. A hard timeout
        // must not rely on the async body's finally running before teardown
        // joins the reactor that is waiting on this exact fixture gate.
        await harness.addFixtureFinalizer(Deferred.succeed(releaseClear, undefined));
        harness.clearGoal.mockImplementationOnce((request) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(clearEntered, undefined);
            yield* Deferred.await(releaseClear);
            return yield* originalClear(request);
          }).pipe(Effect.onExit((exit) => Deferred.done(clearCompleted, Exit.asVoid(exit)))),
        );
        try {
          await Effect.runPromise(
            harness.engine.dispatch({
              type: "thread.goal.clear",
              commandId: CommandId.make("pending-account-goal-clear"),
              threadId,
              expectedUpdatedAt: replacement.updatedAt,
              createdAt: "2026-01-01T00:00:05.000Z",
            }),
          );
          await harness.awaitOwnedObserver(Deferred.await(clearEntered));
          expect((await harness.readThreadDetail(threadId))?.goal).toEqual(replacement);
          expect(harness.goalOperations).toEqual(["set", "clear", "set"]);
          expect(harness.clearGoal).toHaveBeenCalledTimes(clearsBefore + 1);
          expect(harness.startSession).toHaveBeenCalledTimes(1);
          expect(harness.stopSession).not.toHaveBeenCalled();
          expect(harness.sendTurn).toHaveBeenCalledTimes(1);
          await Effect.runPromise(Deferred.succeed(releaseClear, undefined));
          // Durable dispatch precedes worker admission and native completion.
          // This exact original effect admits drain, which then owns the
          // synchronized goal commit before the unchanged state observer.
          await harness.awaitOwnedObserver(Deferred.await(clearCompleted));
          await harness.drain();
          await waitFor(async () => (await harness.readThreadDetail(threadId))?.goal === null);
        } finally {
          await Effect.runPromise(Deferred.succeed(releaseClear, undefined));
        }
        await harness.drain();
        expect(harness.goalOperations).toEqual(["set", "clear", "set", "clear"]);
        expect(harness.startSession).toHaveBeenCalledTimes(1);
        expect(harness.stopSession).not.toHaveBeenCalled();
        expect(harness.sendTurn).toHaveBeenCalledTimes(1);
        expect(harness.runtimeSessions[0]?.maxConcurrentSubagents).toBeNull();
        expect((await harness.readThreadDetail(threadId))?.subagentLimits).toBeUndefined();
        // Only an actual next turn requests account policy. An unqualified
        // optional override keeps the current owner, with a separate notice.
        await send(harness, "turn-after-control-only-account-edit");
        if (subagentConcurrency === true) {
          expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
            maxConcurrentSubagents: 15,
            requireIdleForSubagentLimitChange: true,
          });
          expect(harness.sendTurn).toHaveBeenCalledTimes(2);
        } else {
          expect(harness.startSession).toHaveBeenCalledTimes(1);
          expect(harness.sendTurn).toHaveBeenCalledTimes(2);
        }
      },
    );

    it.each([false, "unknown"] as const)(
      "adopts an existing active-goal context at startup with %s concurrency support without replacing unknown policy",
      async (subagentConcurrency) => {
        const logMessages: unknown[] = [];
        const harness = await createHarness({
          startReactor: false,
          threadGoals: "supported",
          subagentConcurrency,
          logMessages,
          providerInstances: {
            [ProviderInstanceId.make("codex")]: {
              driver: ProviderDriverKind.make("codex"),
              defaultMaxConcurrentSubagents: 15,
            },
          },
        });
        await harness.setRunningCodexTurn(
          asTurnId("synthetic-pre-start-goal-turn"),
          "2026-01-01T00:00:01.000Z",
        );
        await harness.markThreadReady(threadId, "2026-01-01T00:00:02.000Z");
        const project = (await harness.readModel()).projects.find(
          (entry) => entry.id === asProjectId("project-1"),
        )!;
        const { activeTurnId: _completed, ...retained } = harness.runtimeSessions[0]!;
        harness.runtimeSessions[0] = {
          ...retained,
          status: "ready",
          cwd: project.workspaceRoot,
          additionalDirectories: [],
          model: "gpt-5-codex",
        };
        const goal = await Effect.runPromise(
          harness.setGoal({
            threadId,
            objective: "Synthetic retained active goal",
            status: "active",
          }),
        );
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.goal.sync",
            commandId: CommandId.make("seed-retained-active-goal"),
            threadId,
            goal,
            createdAt: goal.updatedAt,
          }),
        );
        const original = harness.runtimeSessions[0];
        expect(original).not.toHaveProperty("maxConcurrentSubagents");
        await harness.startReactor();
        await harness.drain();
        // Both startup goal eligibility and session adoption inspect exact
        // account capabilities. Lack of numeric-policy support must not abort
        // adoption or guess policy from the new account preference.
        expect(harness.getCapabilities).toHaveBeenCalledTimes(2);
        expect(harness.getCapabilities).toHaveBeenCalledWith(ProviderInstanceId.make("codex"));
        expect(harness.runtimeSessions[0]).toBe(original);
        expect(harness.runtimeSessions[0]).not.toHaveProperty("maxConcurrentSubagents");
        expect(harness.startSession).not.toHaveBeenCalled();
        expect(harness.stopSession).not.toHaveBeenCalled();
        expect(harness.sendTurn).not.toHaveBeenCalled();
        expect(harness.goalOperations).toEqual(["set"]);
        expect(logMessages.join(" ")).not.toContain("provider goal resume failed during startup");
        expect((await harness.readThreadDetail(threadId))?.goal?.objective).toBe(
          "Synthetic retained active goal",
        );
      },
    );

    it.each([
      ["known exact-owner numeric policy", "codex", "codex", 9, 9],
      ["known exact-owner native inheritance", "codex", "codex", null, null],
      ["unknown exact-owner policy", "codex", "codex", undefined, undefined],
      ["a different account's policy", "codex", "codex-former-account", 9, null],
      ["a different driver's same-id policy", "claudeAgent", "codex", 9, null],
    ] as const)(
      "materializes goal controls retaining only %s without applying an account preference",
      async (_label, providerName, providerInstanceId, priorPolicy, expectedPolicy) => {
        const harness = await createHarness({
          standalone: true,
          threadGoals: "supported",
          subagentConcurrency: false,
        });
        await accountDefault(harness, 15);
        // Seed a durable old session without any current native inventory.
        // Account plus driver identity jointly authorize retaining its policy;
        // an absent numeric witness must not be replaced by a guessed default.
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("seed-control-materialized-policy"),
            threadId,
            session: {
              threadId,
              providerName,
              providerInstanceId: ProviderInstanceId.make(providerInstanceId),
              ...(priorPolicy !== undefined ? { maxConcurrentSubagents: priorPolicy } : {}),
              status: "ready",
              activeTurnId: null,
              runtimeMode: "full-access",
              lastError: null,
              updatedAt: "2026-01-01T00:00:01.000Z",
            },
            createdAt: "2026-01-01T00:00:01.000Z",
          }),
        );
        const goalSetCompleted = observeNextGoalSetCompletion(harness);
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.goal.set",
            commandId: CommandId.make("control-retained-policy-goal"),
            threadId,
            objective: "Synthetic policy-preserving goal",
            status: "active",
            expectedUpdatedAt: null,
            createdAt: "2026-01-01T00:00:02.000Z",
          }),
        );
        expect(await harness.awaitOwnedObserver(Deferred.await(goalSetCompleted))).toMatchObject({
          threadId,
          objective: "Synthetic policy-preserving goal",
        });
        await harness.drain();
        await waitFor(() => harness.setGoal.mock.calls.length === 1);
        await harness.drain();
        const nativeStart = harness.startSession.mock.calls[0]?.[1];
        expect(harness.startSession).toHaveBeenCalledTimes(1);
        expect(nativeStart).toMatchObject({ provider: "codex", providerInstanceId: "codex" });
        if (expectedPolicy === undefined)
          expect(nativeStart).not.toHaveProperty("maxConcurrentSubagents");
        else expect(nativeStart).toHaveProperty("maxConcurrentSubagents", expectedPolicy);
        expect(harness.sendTurn).not.toHaveBeenCalled();
        expect(harness.stopSession).not.toHaveBeenCalled();
        expect((await harness.readThreadDetail(threadId))?.subagentLimits).toBeUndefined();
      },
    );

    it("leaves a fresh goal context on native policy while retaining saved legacy and account preferences", async () => {
      const harness = await createHarness({
        standalone: true,
        threadGoals: "supported",
        subagentConcurrency: false,
        providerInstances: {
          [ProviderInstanceId.make("codex")]: {
            driver: ProviderDriverKind.make("codex"),
            defaultMaxConcurrentSubagents: 15,
            config: { maxConcurrentSubagents: 6 },
          },
        },
      });
      const goalSetCompleted = observeNextGoalSetCompletion(harness);
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.goal.set",
          commandId: CommandId.make("fresh-control-legacy-config-goal"),
          threadId,
          objective: "Synthetic fresh control-only goal",
          status: "active",
          expectedUpdatedAt: null,
          createdAt: "2026-01-01T00:00:01.000Z",
        }),
      );
      expect(await harness.awaitOwnedObserver(Deferred.await(goalSetCompleted))).toMatchObject({
        threadId,
        objective: "Synthetic fresh control-only goal",
      });
      await harness.drain();
      await waitFor(() => harness.setGoal.mock.calls.length === 1);
      await harness.drain();
      expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
        providerInstanceId: "codex",
        // Control-only startup does not adopt a newly saved numeric override;
        // explicit native inheritance suppresses durable and legacy recovery.
        maxConcurrentSubagents: null,
      });
      expect(
        (await Effect.runPromise(harness.serverSettings.getSettings)).providerInstances[
          ProviderInstanceId.make("codex")
        ],
      ).toMatchObject({
        defaultMaxConcurrentSubagents: 15,
        config: { maxConcurrentSubagents: 6 },
      });
      expect(harness.sendTurn).not.toHaveBeenCalled();
      expect(harness.stopSession).not.toHaveBeenCalled();
    });

    it("materializes only on the next send and keeps a child-wake race pending without replay", async () => {
      const harness = await createHarness({ standalone: true });
      await change(harness, "limit-three", { codex: 3, claude: 8 });
      expect(harness.startSession).not.toHaveBeenCalled();
      await send(harness, "initial-limit-send");
      expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({ maxConcurrentSubagents: 3 });
      expect(harness.runtimeSessions[0]?.maxConcurrentSubagents).toBe(3);
      await harness.markThreadReady(threadId, "2026-01-01T00:00:02.000Z");
      await change(harness, "limit-seven", { codex: 7, claude: 8 });
      expect((await harness.readThreadDetail(threadId))?.session).toMatchObject({
        status: "ready",
        activeTurnId: null,
      });
      expect(harness.runtimeSessions[0]).toMatchObject({
        status: "ready",
        maxConcurrentSubagents: 3,
      });
      expect(harness.startSession).toHaveBeenCalledTimes(1);
      await send(harness, "changed-limit-send");
      expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
        maxConcurrentSubagents: 7,
        requireIdleForSubagentLimitChange: true,
      });

      await harness.markThreadReady(threadId, "2026-01-01T00:00:04.000Z");
      await change(harness, "limit-nine", { codex: 9, claude: 8 });
      harness.startSession.mockImplementationOnce(() =>
        Effect.fail(
          new ProviderAdapterRequestError({
            provider: "codex",
            method: "startSession",
            detail: "Subagent work is active.",
            remoteErrorTag: "subagent-concurrency-active",
          }),
        ),
      );
      await send(harness, "child-woke-send");
      expect(harness.sendTurn).toHaveBeenCalledTimes(3);
      expect(harness.runtimeSessions[0]?.maxConcurrentSubagents).toBe(7);
      expect((await harness.readThreadDetail(threadId))?.subagentLimits).toEqual({
        codex: 9,
        claude: 8,
      });
      expect(harness.stopSession).not.toHaveBeenCalled();

      await harness.markThreadReady(threadId, "2026-01-01T00:00:06.000Z");
      await change(harness, "reset-limit", {});
      await send(harness, "reset-limit-send");
      expect(harness.startSession.mock.calls.at(-1)?.[1]).toMatchObject({
        maxConcurrentSubagents: null,
        requireIdleForSubagentLimitChange: true,
      });
      expect(harness.runtimeSessions[0]?.maxConcurrentSubagents).toBeNull();
    });

    async function contextOverride(
      harness: Awaited<ReturnType<typeof createHarness>>,
      key: string,
      value: number | null,
    ) {
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.meta.update",
          commandId: CommandId.make(key),
          threadId,
          codexContextWindowOverride: value,
        }),
      );
      await harness.drain();
    }
    async function contextDefault(
      harness: Awaited<ReturnType<typeof createHarness>>,
      value: number | undefined,
    ) {
      const settings = await Effect.runPromise(harness.serverSettings.getSettings);
      const instanceId = ProviderInstanceId.make("codex");
      const instance = settings.providerInstances[instanceId] ?? {
        driver: ProviderDriverKind.make("codex"),
      };
      const { defaultCodexContextWindowOverride: _old, ...retained } = instance;
      await Effect.runPromise(
        harness.serverSettings.updateSettings({
          providerInstances: {
            ...settings.providerInstances,
            [instanceId]: {
              ...retained,
              ...(value !== undefined ? { defaultCodexContextWindowOverride: value } : {}),
            },
          },
        }),
      );
    }

    it("uses the saved Codex effort on a direct start without a picker payload", async () => {
      const selection = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-6.3-astra",
        options: [{ id: "reasoningEffort", value: "persistent" }],
      };
      const harness = await createHarness({
        standalone: true,
        sessionModelSwitch: "in-session",
        threadModelSelection: selection,
      });
      await send(harness, "direct-without-picker");
      expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({ modelSelection: selection });
      expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({ modelSelection: selection });
    });

    it("defers a percentage-only change while work belongs to a draining daemon", async () => {
      let draining = false;
      const harness = await createHarness({
        standalone: true,
        codexPostTurnCompaction: true,
        isSessionDraining: (id) => id === threadId && draining,
        threadModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-6.3-astra",
          options: [{ id: "reasoningEffort", value: "persistent" }],
        },
      });
      await contextDefault(harness, 800_000);
      await send(harness, "owner-start");
      draining = true;
      await harness.markThreadReady(threadId, "2026-01-01T00:00:03.000Z");
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.meta.update",
          commandId: CommandId.make("change-while-draining"),
          threadId,
          codexPostTurnPercent: 70,
        }),
      );
      await harness.drain();
      await send(harness, "owner-continue");
      expect(harness.startSession).toHaveBeenCalledTimes(1);
      expect(harness.sendTurn).toHaveBeenCalledTimes(2);
      await harness.markThreadReady(threadId, "2026-01-01T00:00:04.000Z");
      draining = false;
      await send(harness, "owner-next");
      expect(harness.startSession.mock.calls.at(-1)?.[1]).toMatchObject({
        codexPostTurnPercent: 70,
        requireIdleForCodexContextWindowChange: true,
      });
    });

    it.each([true, false])(
      "guards post-reply policy changes on an idle Persistent owner with support %s",
      async (supported) => {
        const harness = await createHarness({
          standalone: true,
          sessionModelSwitch: "in-session",
          codexPostTurnCompaction: supported,
          threadModelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-6.3-astra",
            options: [{ id: "reasoningEffort", value: "persistent" }],
          },
        });
        await contextDefault(harness, 1_000_000);
        await send(harness, "initial-post-reply");
        expect(harness.startSession.mock.calls[0]?.[1]?.codexPostTurnPercent).toBe(
          supported ? 50 : undefined,
        );
        await harness.markThreadReady(threadId, "2026-01-01T00:00:03.000Z");
        await send(harness, "unchanged-post-reply");
        expect(harness.startSession).toHaveBeenCalledTimes(1);
        await harness.markThreadReady(threadId, "2026-01-01T00:00:04.000Z");
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.meta.update",
            commandId: CommandId.make("timing-only"),
            threadId,
            codexPostTurnPercent: 67,
          }),
        );
        await harness.drain();
        expect(harness.startSession).toHaveBeenCalledTimes(1);
        await send(harness, "updated-post-reply");
        expect(harness.startSession).toHaveBeenCalledTimes(supported ? 2 : 1);
        if (supported)
          expect(harness.startSession.mock.calls.at(-1)?.[1]).toMatchObject({
            codexContextWindowOverride: 1_000_000,
            codexPostTurnPercent: 67,
            requireIdleForCodexContextWindowChange: true,
          });
        expect(harness.sendTurn).toHaveBeenCalledTimes(3);
      },
    );

    async function compactionOverride(
      harness: Awaited<ReturnType<typeof createHarness>>,
      value: number | undefined,
    ) {
      const settings = await Effect.runPromise(harness.serverSettings.getSettings);
      const instanceId = ProviderInstanceId.make("codex");
      const instance = settings.providerInstances[instanceId] ?? {
        driver: ProviderDriverKind.make("codex"),
      };
      await Effect.runPromise(
        harness.serverSettings.updateSettings({
          providerInstances: {
            ...settings.providerInstances,
            [instanceId]: {
              ...instance,
              config: value === undefined ? {} : { autoCompactTokenLimit: value },
            },
          },
        }),
      );
    }

    it.each([undefined, null, 472_000])(
      "reconciles the same 800K context with %s compaction evidence through the final idle guard",
      async (evidence) => {
        const harness = await createHarness({
          standalone: true,
          // A current native opening always mints an exact generation. Missing
          // generation must not qualify compaction evidence in projections.
          subagentRuntimeId: SubagentRuntimeId.make("00000000-0000-4000-8000-000000000023"),
        });
        await contextOverride(harness, "paired-context-seed", 800_000);
        await send(harness, "paired-context-seed-send");
        await harness.markThreadReady(threadId, "2026-01-01T00:00:02.000Z");
        const { codexAutoCompactTokenLimit: _former, ...legacy } = harness.runtimeSessions[0]!;
        const resumeCursor = legacy.resumeCursor;
        harness.runtimeSessions[0] = {
          ...legacy,
          ...(evidence === undefined ? {} : { codexAutoCompactTokenLimit: evidence }),
        };
        await send(harness, "paired-context-migration-send");
        expect(harness.startSession).toHaveBeenCalledTimes(2);
        expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
          codexContextWindowOverride: 800_000,
          requireIdleForCodexContextWindowChange: true,
          resumeCursor,
        });
        expect(harness.runtimeSessions[0]?.codexAutoCompactTokenLimit).toBe(800_000);
        expect(
          (await harness.readThreadDetail(threadId))?.session?.codexAutoCompactTokenLimit,
        ).toBe(800_000);
        expect(harness.sendTurn).toHaveBeenCalledTimes(2);
        expect(harness.stopSession).not.toHaveBeenCalled();
      },
    );

    it("reuses exact paired 800K process proof without reopening or replaying input", async () => {
      const harness = await createHarness({ standalone: true });
      await contextOverride(harness, "paired-reuse-seed", 800_000);
      await send(harness, "paired-reuse-seed-send");
      await harness.markThreadReady(threadId, "2026-01-01T00:00:02.000Z");
      const current = harness.runtimeSessions[0];
      await send(harness, "paired-reuse-followup");
      expect(harness.runtimeSessions[0]).toBe(current);
      expect(harness.startSession).toHaveBeenCalledTimes(1);
      expect(harness.sendTurn).toHaveBeenCalledTimes(2);
      expect(harness.stopSession).not.toHaveBeenCalled();
    });

    it("retains a busy legacy context for steering and migrates only after separately observed native idle", async () => {
      const harness = await createHarness({
        standalone: true,
        liveSteer: "supported",
        subagentRuntimeId: SubagentRuntimeId.make("00000000-0000-4000-8000-000000000023"),
      });
      await contextOverride(harness, "paired-busy-seed", 800_000);
      await send(harness, "paired-busy-seed-send");
      const rootTurnId = asTurnId("paired-busy-seed-send-native-turn");
      const { codexAutoCompactTokenLimit: _former, ...legacy } = harness.runtimeSessions[0]!;
      harness.runtimeSessions[0] = {
        ...legacy,
        status: "running",
        activeTurnId: rootTurnId,
      };
      const busy = harness.runtimeSessions[0];
      const getCapabilities = harness.getCapabilities.getMockImplementation()!;
      harness.getCapabilities.mockImplementation((instanceId) =>
        getCapabilities(instanceId).pipe(
          Effect.map(
            ({ codexContextCompaction: _formerCapability, ...legacyCapabilities }) =>
              legacyCapabilities,
          ),
        ),
      );
      const messageId = asMessageId("paired-busy-retained-steer");
      const acceptedSteer = Effect.runSync(
        Deferred.make<{
          readonly request: Parameters<ProviderServiceShape["steerTurn"]>[0];
          readonly turn: ProviderTurnStartResult;
        }>(),
      );
      harness.steerTurn.mockImplementationOnce((input) =>
        Effect.succeed({ threadId: input.threadId, turnId: input.expectedTurnId }).pipe(
          Effect.tap((turn) => Deferred.succeed(acceptedSteer, { request: input, turn })),
        ),
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.steer",
          commandId: CommandId.make("paired-busy-retained-steer"),
          threadId,
          message: {
            messageId,
            role: "user",
            text: "Synthetic retained-root guidance",
            attachments: [],
          },
          createdAt: "2026-01-01T00:00:03.000Z",
        }),
      );
      // Durable admission precedes this exact successful retained-root steer.
      // Observe its unchanged fake effect before the acceptance projection poll.
      const accepted = await harness.awaitOwnedObserver(Deferred.await(acceptedSteer));
      expect(accepted.request).toMatchObject({ threadId, messageId, expectedTurnId: rootTurnId });
      expect(accepted.turn).toEqual({ threadId, turnId: rootTurnId });
      await waitFor(
        async () =>
          (await harness.readThreadDetail(threadId))?.activities.some(
            (activity) =>
              activity.kind === "provider.turn.steer.accepted" &&
              (activity.payload as Readonly<Record<string, unknown>> | undefined)?.messageId ===
                messageId,
          ) === true,
      );
      await harness.drain();
      expect(harness.startSession).toHaveBeenCalledTimes(1);
      expect(harness.runtimeSessions[0]).toBe(busy);
      expect(harness.runtimeSessions[0]).not.toHaveProperty("codexAutoCompactTokenLimit");
      expect(harness.runtimeSessions[0]?.activeTurnId).toBe(rootTurnId);
      expect(harness.steerTurn).toHaveBeenCalledTimes(1);
      expect(harness.steerTurn.mock.calls[0]?.[0].expectedTurnId).toBe(rootTurnId);
      expect(harness.sendTurn).toHaveBeenCalledTimes(1);
      expect(harness.stopSession).not.toHaveBeenCalled();
      // Saving/steering cannot upgrade an old owner. Qualify a current owner
      // separately before the later idle materialization is allowed to open.
      harness.getCapabilities.mockImplementation(getCapabilities);
      await harness.markThreadReady(threadId, "2026-01-01T00:00:04.000Z");
      const { activeTurnId: _completed, ...idle } = harness.runtimeSessions[0]!;
      harness.runtimeSessions[0] = { ...idle, status: "ready" };
      await send(harness, "paired-busy-after-idle");
      expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
        codexContextWindowOverride: 800_000,
        requireIdleForCodexContextWindowChange: true,
      });
      expect(harness.runtimeSessions[0]?.codexAutoCompactTokenLimit).toBe(800_000);
      expect(harness.sendTurn).toHaveBeenCalledTimes(2);
      expect(harness.stopSession).not.toHaveBeenCalled();
      expect(harness.interruptTurn).not.toHaveBeenCalled();
    });

    it.each(["local", "daemon"] as const)(
      "retains the exact legacy process when a child wakes during %s compaction migration admission",
      async (transport) => {
        const runtimeId = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000030");
        const harness = await createHarness({ standalone: true, subagentRuntimeId: runtimeId });
        await contextOverride(harness, "paired-child-seed", 800_000);
        await send(harness, "paired-child-seed-send");
        await harness.markThreadReady(threadId, "2026-01-01T00:00:02.000Z");
        const { codexAutoCompactTokenLimit: _former, ...legacy } = harness.runtimeSessions[0]!;
        harness.runtimeSessions[0] = legacy;
        const error = reconfigurationRefusal(transport, "codex-context-window-active");
        harness.startSession.mockImplementationOnce(() => Effect.fail(error));
        await send(harness, "paired-child-retained-send");
        expect(harness.startSession).toHaveBeenCalledTimes(2);
        expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
          codexContextWindowOverride: 800_000,
          requireIdleForCodexContextWindowChange: true,
        });
        expect(harness.runtimeSessions).toHaveLength(1);
        expect(harness.runtimeSessions[0]).toBe(legacy);
        expect(harness.runtimeSessions[0]?.subagentRuntimeId).toBe(runtimeId);
        expect(harness.runtimeSessions[0]?.codexContextWindowOverride).toBe(800_000);
        expect(harness.runtimeSessions[0]).not.toHaveProperty("codexAutoCompactTokenLimit");
        expect((await harness.readThreadDetail(threadId))?.codexContextWindowOverride).toBe(
          800_000,
        );
        expect(harness.sendTurn).toHaveBeenCalledTimes(2);
        expect(harness.stopSession).not.toHaveBeenCalled();
        expect(harness.interruptTurn).not.toHaveBeenCalled();
        await harness.markThreadReady(threadId, "2026-01-01T00:00:04.000Z");
        await send(harness, "paired-child-after-idle");
        expect(harness.startSession).toHaveBeenCalledTimes(3);
        expect(harness.runtimeSessions[0]?.codexAutoCompactTokenLimit).toBe(800_000);
        expect(harness.sendTurn).toHaveBeenCalledTimes(3);
        expect(harness.stopSession).not.toHaveBeenCalled();
        expect(harness.interruptTurn).not.toHaveBeenCalled();
      },
    );

    it.each([false, "unknown"] as const)(
      "refuses %s paired-compaction owners before numeric context materialization",
      async (support) => {
        const harness = await createHarness({ standalone: true, codexContextCompaction: support });
        await contextOverride(harness, "paired-unqualified-seed", 800_000);
        const preparation = observeFreshFailurePreparation(harness);
        await send(harness, `paired-unqualified-${support}`, true, undefined, preparation);
        expect(harness.startSession).not.toHaveBeenCalled();
        expect(harness.sendTurn).not.toHaveBeenCalled();
        expect(harness.stopSession).not.toHaveBeenCalled();
        expect((await harness.readThreadDetail(threadId))?.codexContextWindowOverride).toBe(
          800_000,
        );
        expect(
          (await harness.readThreadDetail(threadId))?.activities.find(
            (activity) => activity.kind === "provider.turn.start.failed",
          )?.payload,
        ).toMatchObject({
          startupFailureCategory: "codex-context-unverified",
          detail: expect.stringContaining("couldn't verify the Codex context window"),
        });
      },
    );

    it("waits for exact held capability preparation before observing a paired-owner refusal without provider calls", async () => {
      const entered = Effect.runSync(Deferred.make<ProviderInstanceId>());
      const release = Effect.runSync(Deferred.make<void>());
      const harness = await createHarness({ standalone: true, codexContextCompaction: "unknown" });
      // Register owned release before dispatch so failure/timeout cleanup can
      // never leave the reactor suspended on a fixture-owned preparation gate.
      await Effect.runPromise(Scope.addFinalizer(scope!, Deferred.succeed(release, undefined)));
      await contextOverride(harness, "paired-held-unqualified-seed", 800_000);
      const original = harness.getCapabilities.getMockImplementation()!;
      harness.getCapabilities.mockImplementation((instanceId) =>
        original(instanceId).pipe(
          Effect.tap((capabilities) => {
            expect(capabilities).not.toHaveProperty("codexContextCompaction");
            return Deferred.succeed(entered, instanceId);
          }),
          Effect.tap(() => Deferred.await(release)),
        ),
      );
      const preparation = observeFreshFailurePreparation(harness);
      const sending = send(harness, "paired-held-unqualified", true, undefined, preparation);
      try {
        expect(await Effect.runPromise(Deferred.await(entered))).toBe(
          ProviderInstanceId.make("codex"),
        );
        expect(harness.startSession).not.toHaveBeenCalled();
        expect(harness.sendTurn).not.toHaveBeenCalled();
        expect(harness.steerTurn).not.toHaveBeenCalled();
        expect(harness.stopSession).not.toHaveBeenCalled();
        expect(
          (await harness.readThreadDetail(threadId))?.activities.some(
            (activity) => activity.kind === "provider.turn.start.failed",
          ),
        ).toBe(false);
      } finally {
        await Effect.runPromise(Deferred.succeed(release, undefined));
        await sending;
      }
      expect(harness.startSession).not.toHaveBeenCalled();
      expect(harness.sendTurn).not.toHaveBeenCalled();
      expect(harness.steerTurn).not.toHaveBeenCalled();
      expect(harness.stopSession).not.toHaveBeenCalled();
      const detail = await harness.readThreadDetail(threadId);
      expect(detail?.codexContextWindowOverride).toBe(800_000);
      expect(
        detail?.activities.find((activity) => activity.kind === "provider.turn.start.failed")
          ?.payload,
      ).toMatchObject({
        startupFailureCategory: "codex-context-unverified",
        detail: expect.stringContaining("couldn't verify the Codex context window"),
      });
    });

    it.each([false, "unknown"] as const)(
      "does not reopen an idle legacy 800K session into a %s paired-compaction owner",
      async (support) => {
        const harness = await createHarness({ standalone: true });
        await contextOverride(harness, "paired-owner-migration-seed", 800_000);
        await send(harness, "paired-owner-migration-first");
        await harness.markThreadReady(threadId, "2026-01-01T00:00:02.000Z");
        const { codexAutoCompactTokenLimit: _former, ...legacy } = harness.runtimeSessions[0]!;
        harness.runtimeSessions[0] = legacy;
        const getCapabilities = harness.getCapabilities.getMockImplementation()!;
        harness.getCapabilities.mockImplementation((instanceId) =>
          getCapabilities(instanceId).pipe(
            Effect.map((capabilities) => {
              const { codexContextCompaction: _old, ...retained } = capabilities;
              return support === "unknown"
                ? retained
                : { ...retained, codexContextCompaction: false };
            }),
          ),
        );
        const preparation = observeFreshFailurePreparation(harness);
        await send(
          harness,
          `paired-owner-migration-refused-${support}`,
          true,
          undefined,
          preparation,
        );
        expect(harness.startSession).toHaveBeenCalledTimes(1);
        expect(harness.sendTurn).toHaveBeenCalledTimes(1);
        expect(harness.runtimeSessions[0]).toBe(legacy);
        expect(harness.runtimeSessions[0]).not.toHaveProperty("codexAutoCompactTokenLimit");
        expect(harness.stopSession).not.toHaveBeenCalled();
        expect((await harness.readThreadDetail(threadId))?.codexContextWindowOverride).toBe(
          800_000,
        );
      },
    );

    it.each([false, "unknown"] as const)(
      "preserves explicit-only account compaction on a %s context/pair owner without legacy replacement",
      async (support) => {
        const harness = await createHarness({
          standalone: true,
          codexContextWindow: support,
          codexContextCompaction: support,
        });
        await compactionOverride(harness, 150_000);
        await send(harness, `explicit-only-first-${support}`);
        expect(harness.startSession.mock.calls[0]?.[1].codexContextWindowOverride).toBeNull();
        expect(harness.runtimeSessions[0]?.codexAutoCompactTokenLimit).toBe(150_000);
        await harness.markThreadReady(threadId, "2026-01-01T00:00:02.000Z");
        const { codexAutoCompactTokenLimit: _former, ...legacy } = harness.runtimeSessions[0]!;
        harness.runtimeSessions[0] = legacy;
        await send(harness, `explicit-only-legacy-${support}`);
        expect(harness.runtimeSessions[0]).toBe(legacy);
        expect(harness.runtimeSessions[0]).not.toHaveProperty("codexAutoCompactTokenLimit");
        expect(harness.startSession).toHaveBeenCalledTimes(1);
        expect(harness.sendTurn).toHaveBeenCalledTimes(2);
        expect(harness.stopSession).not.toHaveBeenCalled();
      },
    );

    it("reconciles explicit account compaction edits and clearing while the context number stays 800K", async () => {
      const harness = await createHarness({ standalone: true });
      await contextOverride(harness, "paired-explicit-context", 800_000);
      await compactionOverride(harness, 150_000);
      await send(harness, "paired-explicit-first");
      expect(harness.runtimeSessions[0]?.codexAutoCompactTokenLimit).toBe(150_000);
      await harness.markThreadReady(threadId, "2026-01-01T00:00:02.000Z");
      await compactionOverride(harness, 600_000);
      expect(harness.startSession).toHaveBeenCalledTimes(1);
      await send(harness, "paired-explicit-changed");
      expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
        codexContextWindowOverride: 800_000,
        requireIdleForCodexContextWindowChange: true,
      });
      expect(harness.runtimeSessions[0]?.codexAutoCompactTokenLimit).toBe(600_000);
      await harness.markThreadReady(threadId, "2026-01-01T00:00:04.000Z");
      await compactionOverride(harness, undefined);
      await send(harness, "paired-explicit-cleared");
      expect(harness.runtimeSessions[0]?.codexAutoCompactTokenLimit).toBe(800_000);
      expect(harness.startSession).toHaveBeenCalledTimes(3);
      expect(harness.sendTurn).toHaveBeenCalledTimes(3);
      expect(harness.stopSession).not.toHaveBeenCalled();
    });

    it("resolves live Codex context account defaults, keeps explicit chat precedence and clears safely", async () => {
      const harness = await createHarness({ standalone: true });
      await contextDefault(harness, 500_000);
      await send(harness, "context-inherited-first");
      expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
        codexContextWindowOverride: 500_000,
      });
      expect(
        (await harness.readThreadDetail(threadId))?.codexContextWindowOverride,
      ).toBeUndefined();
      await harness.markThreadReady(threadId, "2026-01-01T00:00:02.000Z");
      await contextOverride(harness, "context-explicit", 600_000);
      await contextDefault(harness, 700_000);
      expect(harness.startSession).toHaveBeenCalledTimes(1);
      await send(harness, "context-explicit-send");
      expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
        codexContextWindowOverride: 600_000,
        requireIdleForCodexContextWindowChange: true,
      });
      await harness.markThreadReady(threadId, "2026-01-01T00:00:04.000Z");
      await contextOverride(harness, "context-reset-to-account", null);
      await send(harness, "context-reset-account-send");
      expect(harness.startSession.mock.calls[2]?.[1]).toMatchObject({
        codexContextWindowOverride: 700_000,
        requireIdleForCodexContextWindowChange: true,
      });
      await harness.markThreadReady(threadId, "2026-01-01T00:00:06.000Z");
      await contextDefault(harness, undefined);
      await send(harness, "context-native-send");
      expect(harness.startSession.mock.calls[3]?.[1]).toMatchObject({
        codexContextWindowOverride: null,
        requireIdleForCodexContextWindowChange: true,
      });
      expect(harness.runtimeSessions[0]?.codexContextWindowOverride).toBeNull();
      expect(harness.stopSession).not.toHaveBeenCalled();
    });

    it("never consumes a disabled Codex account's context default during ordinary preparation", async () => {
      const instanceId = ProviderInstanceId.make("codex");
      const harness = await createHarness({
        standalone: true,
        codexContextWindow: false,
        providerInstances: {
          [instanceId]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: false,
            defaultCodexContextWindowOverride: 500_000,
          },
        },
      });
      // Isolate default resolution from the unchanged downstream disabled-owner
      // admission. The synthetic provider refuses; no native process is started.
      const refused = Effect.runSync(Deferred.make<void>());
      harness.startSession.mockImplementationOnce(() =>
        Effect.fail(
          new ProviderAdapterRequestError({
            provider: "codex",
            method: "startSession",
            detail: "Synthetic disabled owner refusal.",
          }),
        ).pipe(Effect.tapError(() => Deferred.succeed(refused, undefined))),
      );
      await send(harness, "disabled-context-default-prepare", true, undefined, { refused });
      expect(harness.startSession).toHaveBeenCalledTimes(1);
      expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
        codexContextWindowOverride: null,
      });
      expect(harness.startSession.mock.calls[0]?.[1]).not.toHaveProperty(
        "requireIdleForCodexContextWindowChange",
      );
      expect(harness.sendTurn).not.toHaveBeenCalled();
      expect(harness.steerTurn).not.toHaveBeenCalled();
      expect(harness.stopSession).not.toHaveBeenCalled();
      expect(
        (await harness.readThreadDetail(threadId))?.codexContextWindowOverride,
      ).toBeUndefined();
    });

    it("never consumes a disabled Codex account's context default during a retained direct steer", async () => {
      const instanceId = ProviderInstanceId.make("codex");
      const harness = await createHarness({
        standalone: true,
        liveSteer: "supported",
        codexContextWindow: false,
        providerInstances: {
          [instanceId]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: false,
            defaultCodexContextWindowOverride: 500_000,
          },
        },
      });
      const root = asTurnId("disabled-context-retained-root");
      await harness.setRunningCodexTurn(root, "2026-01-01T00:00:01.000Z");
      // This retained-process fixture qualifies only context default selection.
      // The existing provider boundary still refuses this disabled owner.
      const refusedSteer = Effect.runSync(
        Deferred.make<{
          readonly request: Parameters<ProviderServiceShape["steerTurn"]>[0];
          readonly error: ProviderAdapterRequestError;
        }>(),
      );
      harness.steerTurn.mockImplementationOnce((input) =>
        Effect.fail(
          new ProviderAdapterRequestError({
            provider: "codex",
            method: "turn/steer",
            detail: "Synthetic disabled owner refusal.",
          }),
        ).pipe(
          Effect.tapError((error) => Deferred.succeed(refusedSteer, { request: input, error })),
        ),
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.steer",
          commandId: CommandId.make("disabled-context-default-steer"),
          threadId,
          message: {
            messageId: asMessageId("disabled-context-default-steer"),
            role: "user",
            text: "Synthetic retained-owner steer",
            attachments: [],
          },
          createdAt: "2026-01-01T00:00:02.000Z",
        }),
      );
      // The refusal must come from the original failed provider effect, not
      // merely a durable dispatch or an invocation of the synthetic mock.
      const refused = await harness.awaitOwnedObserver(Deferred.await(refusedSteer));
      expect(refused.request).toMatchObject({
        threadId,
        messageId: asMessageId("disabled-context-default-steer"),
        expectedTurnId: root,
      });
      expect(refused.error).toBeInstanceOf(ProviderAdapterRequestError);
      expect(refused.error).toMatchObject({
        provider: "codex",
        method: "turn/steer",
        detail: "Synthetic disabled owner refusal.",
      });
      await waitFor(
        async () =>
          (await harness.readThreadDetail(threadId))?.activities.some(
            (activity) => activity.kind === "provider.turn.steer.failed",
          ) === true,
      );
      await harness.drain();
      expect(harness.steerTurn).toHaveBeenCalledTimes(1);
      expect(harness.startSession).not.toHaveBeenCalled();
      expect(harness.sendTurn).not.toHaveBeenCalled();
      expect(harness.stopSession).not.toHaveBeenCalled();
      expect(harness.runtimeSessions[0]?.activeTurnId).toBe(root);
      expect(harness.runtimeSessions[0]).not.toHaveProperty("codexContextWindowOverride");
      expect(
        (await harness.readThreadDetail(threadId))?.codexContextWindowOverride,
      ).toBeUndefined();
    });

    it("defers context and combined policy changes on native child-wake refusal without replay", async () => {
      const harness = await createHarness({
        standalone: true,
        subagentRuntimeId: SubagentRuntimeId.make("00000000-0000-4000-8000-000000000020"),
      });
      await contextOverride(harness, "context-before-wake", 500_000);
      await send(harness, "context-before-wake-send");
      expect((await harness.readThreadDetail(threadId))?.session?.codexContextWindowOverride).toBe(
        500_000,
      );
      await harness.markThreadReady(threadId, "2026-01-01T00:00:02.000Z");
      await contextOverride(harness, "context-after-wake", 600_000);
      await change(harness, "combined-subagent-change", { codex: 5 });
      harness.startSession.mockImplementationOnce(() =>
        Effect.fail(
          new ProviderAdapterRequestError({
            provider: "codex",
            method: "session/reconfigure",
            detail: "Native work is uncertain.",
            remoteErrorTag: "codex-context-window-active",
          }),
        ),
      );
      await send(harness, "context-wake-retained-send");
      expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
        codexContextWindowOverride: 600_000,
        requireIdleForCodexContextWindowChange: true,
        requireIdleForSubagentLimitChange: true,
      });
      expect(harness.runtimeSessions[0]?.codexContextWindowOverride).toBe(500_000);
      expect((await harness.readThreadDetail(threadId))?.session?.codexContextWindowOverride).toBe(
        500_000,
      );
      expect((await harness.readThreadDetail(threadId))?.codexContextWindowOverride).toBe(600_000);
      expect(harness.sendTurn).toHaveBeenCalledTimes(2);
      expect(harness.stopSession).not.toHaveBeenCalled();
      await harness.markThreadReady(threadId, "2026-01-01T00:00:04.000Z");
      await send(harness, "context-after-idle-send");
      expect(harness.runtimeSessions[0]?.codexContextWindowOverride).toBe(600_000);
      expect(harness.runtimeSessions[0]?.maxConcurrentSubagents).toBe(5);
    });

    it.each([false, "unknown"] as const)(
      "refuses numeric Codex context intent with %s support",
      async (support) => {
        const harness = await createHarness({ standalone: true, codexContextWindow: support });
        await contextDefault(harness, 500_000);
        const preparation = observeFreshFailurePreparation(harness);
        await send(harness, `unqualified-context-${support}`, true, undefined, preparation);
        expect(harness.startSession).not.toHaveBeenCalled();
        expect(harness.sendTurn).not.toHaveBeenCalled();
      },
    );

    it.each([false, "unknown"] as const)(
      "delivers a follow-up through the exact configured Codex owner with %s context capability",
      async (support) => {
        const instanceId = ProviderInstanceId.make("codex");
        const runtimeId = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000031");
        const harness = await createHarness({ standalone: true, subagentRuntimeId: runtimeId });
        await contextOverride(harness, "configured-context-seed", 1_000_000);
        await send(harness, "configured-context-first-send");
        await harness.markThreadReady(threadId, "2026-01-01T00:00:02.000Z");
        // A failed native turn can leave an idle owner holding its opening
        // policy. Reuse sends the new message through that exact owner.
        harness.runtimeSessions[0] = { ...harness.runtimeSessions[0]!, status: "error" };
        harness.getCapabilities.mockImplementation(() =>
          Effect.succeed({
            sessionModelSwitch: "in-session",
            liveSteer: "supported",
            subagentPolicyContinuation: true,
            ...(support === "unknown"
              ? {}
              : { codexContextWindow: false, codexContextCompaction: false }),
          }),
        );
        await send(harness, `configured-context-follow-up-${support}`);

        expect(harness.sendTurn).toHaveBeenCalledTimes(2);
        expect(harness.sendTurn.mock.calls[1]?.[0]).toMatchObject({
          messageId: asMessageId(`configured-context-follow-up-${support}`),
          input: "Hello",
        });
        expect(harness.sendTurn.mock.calls[1]?.[0].expectedSubagentPolicySession).toEqual({
          threadId,
          providerInstanceId: instanceId,
          subagentRuntimeId: runtimeId,
          codexContextWindowOverride: 1_000_000,
          codexAutoCompactTokenLimit: 1_000_000,
        });
        expect(harness.startSession).toHaveBeenCalledTimes(1);
        expect(harness.steerTurn).not.toHaveBeenCalled();
        expect(harness.stopSession).not.toHaveBeenCalled();
      },
    );

    it.each(["different runtime", "different compaction", "legacy daemon"] as const)(
      "refuses an unqualified Codex follow-up with %s",
      async (mismatch) => {
        const runtimeId = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000031");
        const harness = await createHarness({ standalone: true, subagentRuntimeId: runtimeId });
        await contextOverride(harness, "refused-context-reuse-seed", 1_000_000);
        await send(harness, "refused-context-reuse-first-send");
        await harness.markThreadReady(threadId, "2026-01-01T00:00:02.000Z");
        harness.runtimeSessions[0] = {
          ...harness.runtimeSessions[0]!,
          ...(mismatch === "different runtime"
            ? { subagentRuntimeId: SubagentRuntimeId.make("00000000-0000-4000-8000-000000000032") }
            : {}),
          ...(mismatch === "different compaction" ? { codexAutoCompactTokenLimit: 800_000 } : {}),
        };
        harness.getCapabilities.mockImplementation(() =>
          Effect.succeed({
            sessionModelSwitch: "in-session",
            liveSteer: "supported",
            ...(mismatch !== "legacy daemon" ? { subagentPolicyContinuation: true } : {}),
          }),
        );
        const key = `refused-context-reuse-${mismatch}`;
        await send(harness, key, true, undefined, observeFreshFailurePreparation(harness));

        const detail = await harness.readThreadDetail(threadId);
        expect(detail?.codexContextWindowOverride).toBe(1_000_000);
        expect(
          detail?.activities.find((activity) => activity.kind === "provider.turn.start.failed")
            ?.payload,
        ).toMatchObject({
          messageId: asMessageId(key),
          startupFailureCategory: "codex-context-unverified",
          detail: expect.stringContaining("couldn't verify the Codex context window"),
        });
        expect(harness.startSession).toHaveBeenCalledTimes(1);
        expect(harness.sendTurn).toHaveBeenCalledTimes(1);
        expect(harness.steerTurn).not.toHaveBeenCalled();
        expect(harness.stopSession).not.toHaveBeenCalled();
      },
    );

    it.each([false, "unknown"] as const)(
      "preserves unsupported %s context Reset intent without new native delivery",
      async (support) => {
        const harness = await createHarness({
          standalone: true,
          subagentRuntimeId: SubagentRuntimeId.make("00000000-0000-4000-8000-000000000020"),
        });
        await contextOverride(harness, "context-reset-known-first", 500_000);
        await send(harness, "context-reset-known-send");
        await harness.markThreadReady(threadId, "2026-01-01T00:00:02.000Z");
        await contextOverride(harness, "context-reset-pending", null);
        harness.getCapabilities.mockImplementation(() =>
          Effect.succeed({
            sessionModelSwitch: "in-session",
            liveSteer: "unsupported",
            ...(support === "unknown" ? {} : { codexContextWindow: false }),
          }),
        );
        const preparation = observeFreshFailurePreparation(harness);
        await send(harness, `context-reset-unqualified-${support}`, true, undefined, preparation);
        expect(harness.startSession).toHaveBeenCalledTimes(1);
        expect(harness.sendTurn).toHaveBeenCalledTimes(1);
        expect(harness.stopSession).not.toHaveBeenCalled();
        expect(harness.runtimeSessions[0]?.codexContextWindowOverride).toBe(500_000);
        expect(
          (await harness.readThreadDetail(threadId))?.session?.codexContextWindowOverride,
        ).toBe(500_000);
        expect((await harness.readThreadDetail(threadId))?.codexContextWindowOverride).toBeNull();
      },
    );

    it.each([false, "unknown"] as const)(
      "steers the active Codex turn with %s context capability and keeps the saved change pending",
      async (support) => {
        const harness = await createHarness({ standalone: true, liveSteer: "supported" });
        await contextOverride(harness, "context-before-steer", 500_000);
        await send(harness, "context-before-steer-send");
        const activeTurnId = asTurnId("context-before-steer-send-native-turn");
        harness.runtimeSessions[0] = {
          ...harness.runtimeSessions[0]!,
          status: "running",
          activeTurnId,
        };
        await contextOverride(harness, "context-pending-steer", 600_000);
        harness.getCapabilities.mockImplementation(() =>
          Effect.succeed({
            sessionModelSwitch: "in-session",
            liveSteer: "supported",
            ...(support === "unknown" ? {} : { codexContextWindow: false }),
          }),
        );
        const messageId = asMessageId(`context-retained-steer-${support}`);
        harness.steerTurn.mockImplementationOnce((input) =>
          Effect.succeed({ threadId: input.threadId, turnId: input.expectedTurnId }),
        );
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.turn.steer",
            commandId: CommandId.make(`context-retained-steer-${support}`),
            threadId,
            message: {
              messageId,
              role: "user",
              text: "Synthetic retained-turn guidance",
              attachments: [],
            },
            createdAt: "2026-01-01T00:00:03.000Z",
          }),
        );
        const disposition = () =>
          harness
            .readThreadDetail(threadId)
            .then((detail) =>
              detail?.activities.find(
                (activity) =>
                  (activity.kind === "provider.turn.steer.accepted" ||
                    activity.kind === "provider.turn.steer.failed") &&
                  (activity.payload as Readonly<Record<string, unknown>> | undefined)?.messageId ===
                    messageId,
              ),
            );
        await waitFor(async () => (await disposition()) !== undefined);
        expect((await disposition())?.kind).toBe("provider.turn.steer.accepted");
        await harness.drain();
        expect(harness.steerTurn).toHaveBeenCalledTimes(1);
        expect(harness.steerTurn.mock.calls[0]?.[0]).toMatchObject({
          threadId,
          messageId,
          expectedTurnId: activeTurnId,
          input: "Synthetic retained-turn guidance",
        });
        expect(harness.startSession).toHaveBeenCalledTimes(1);
        expect(harness.sendTurn).toHaveBeenCalledTimes(1);
        expect(harness.stopSession).not.toHaveBeenCalled();
        expect(harness.runtimeSessions[0]?.codexContextWindowOverride).toBe(500_000);
        expect((await harness.readThreadDetail(threadId))?.codexContextWindowOverride).toBe(
          600_000,
        );
      },
    );

    it.each([
      ["exact numeric", "codex", "codex", 500_000, 500_000],
      ["exact inherited", "codex", "codex", null, null],
      ["exact unknown", "codex", "codex", undefined, undefined],
      ["different account", "codex", "codex-former-account", 500_000, null],
      ["different driver", "claudeAgent", "codex", 500_000, null],
    ] as const)(
      "retains only %s context evidence for control-only materialization",
      async (_label, providerName, providerInstanceId, prior, expected) => {
        const harness = await createHarness({ standalone: true, threadGoals: "supported" });
        await contextDefault(harness, 700_000);
        await contextOverride(harness, "context-pending-control-only", 600_000);
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("context-control-prior-session"),
            threadId,
            session: {
              threadId,
              providerName,
              providerInstanceId: ProviderInstanceId.make(providerInstanceId),
              ...(prior !== undefined ? { codexContextWindowOverride: prior } : {}),
              status: "ready",
              activeTurnId: null,
              runtimeMode: "full-access",
              lastError: null,
              updatedAt: "2026-01-01T00:00:01.000Z",
            },
            createdAt: "2026-01-01T00:00:01.000Z",
          }),
        );
        const goalSetCompleted = observeNextGoalSetCompletion(harness);
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.goal.set",
            commandId: CommandId.make("context-control-goal"),
            threadId,
            objective: "Synthetic retained context control",
            status: "active",
            expectedUpdatedAt: null,
            createdAt: "2026-01-01T00:00:02.000Z",
          }),
        );
        expect(await harness.awaitOwnedObserver(Deferred.await(goalSetCompleted))).toMatchObject({
          threadId,
          objective: "Synthetic retained context control",
        });
        await harness.drain();
        await waitFor(() => harness.setGoal.mock.calls.length === 1);
        await harness.drain();
        expect(harness.startSession).toHaveBeenCalledTimes(1);
        const start = harness.startSession.mock.calls[0]?.[1];
        if (expected === undefined) expect(start).not.toHaveProperty("codexContextWindowOverride");
        else expect(start).toHaveProperty("codexContextWindowOverride", expected);
        expect(start).not.toHaveProperty("requireIdleForCodexContextWindowChange");
        expect(harness.sendTurn).not.toHaveBeenCalled();
        expect(harness.stopSession).not.toHaveBeenCalled();
        expect((await harness.readThreadDetail(threadId))?.codexContextWindowOverride).toBe(
          600_000,
        );
      },
    );

    it("selects only each exact Codex account's context default on account switches", async () => {
      const first = ProviderInstanceId.make("codex-first-context-account");
      const second = ProviderInstanceId.make("codex-second-context-account");
      const inherited = ProviderInstanceId.make("codex-native-context-account");
      const harness = await createHarness({
        standalone: true,
        threadModelSelection: { instanceId: first, model: "synthetic-model" },
        providerInstances: {
          [first]: {
            driver: ProviderDriverKind.make("codex"),
            defaultCodexContextWindowOverride: 500_000,
          },
          [second]: {
            driver: ProviderDriverKind.make("codex"),
            defaultCodexContextWindowOverride: 700_000,
          },
          [inherited]: { driver: ProviderDriverKind.make("codex") },
        },
      });
      await send(harness, "context-first-owner-send");
      expect(harness.startSession.mock.calls[0]?.[2]).toBeUndefined();
      expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
        providerInstanceId: first,
        codexContextWindowOverride: 500_000,
      });
      await harness.markThreadReady(threadId, "2026-01-01T00:00:02.000Z");
      // An explicit account switch may stop the old chat owner. Bind that
      // authority to the exact live inventory even when both accounts use
      // the same driver and model, and discard it on the next switch.
      const firstOwner = harness.runtimeSessions[0];
      expect(firstOwner?.providerInstanceId).toBe(first);
      await send(harness, "context-second-owner-send", false, {
        instanceId: second,
        model: "synthetic-model",
      });
      expect(harness.startSession.mock.calls[1]?.[2]).toBe(firstOwner);
      expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
        providerInstanceId: second,
        codexContextWindowOverride: 700_000,
      });
      expect(harness.startSession.mock.calls[1]?.[1]).not.toHaveProperty(
        "requireIdleForCodexContextWindowChange",
      );
      await harness.markThreadReady(threadId, "2026-01-01T00:00:04.000Z");
      const secondOwner = harness.runtimeSessions[0];
      expect(secondOwner?.providerInstanceId).toBe(second);
      await send(harness, "context-inherited-owner-send", false, {
        instanceId: inherited,
        model: "synthetic-model",
      });
      expect(harness.startSession.mock.calls[2]?.[2]).toBe(secondOwner);
      expect(harness.startSession.mock.calls[2]?.[1]).toMatchObject({
        providerInstanceId: inherited,
        codexContextWindowOverride: null,
      });
      expect(
        (await harness.readThreadDetail(threadId))?.codexContextWindowOverride,
      ).toBeUndefined();
    });

    it("keeps saved context edits lifecycle-neutral while root work is active", async () => {
      const harness = await createHarness({ standalone: true, liveSteer: "supported" });
      await contextOverride(harness, "context-running-first", 500_000);
      await send(harness, "context-running-first-send");
      await contextOverride(harness, "context-running-edit", 600_000);
      await contextDefault(harness, 700_000);
      expect(harness.startSession).toHaveBeenCalledTimes(1);
      expect(harness.runtimeSessions[0]?.codexContextWindowOverride).toBe(500_000);
      expect(harness.stopSession).not.toHaveBeenCalled();
      await harness.markThreadReady(threadId, "2026-01-01T00:00:02.000Z");
      await send(harness, "context-running-after-idle");
      expect(harness.runtimeSessions[0]?.codexContextWindowOverride).toBe(600_000);
      // A same-account policy replacement still needs native idle proof.
      expect(harness.startSession.mock.calls[1]?.[2]).toBeUndefined();
    });

    it("keeps an unqualified inheritance reset pending without replacing its current numeric owner", async () => {
      const harness = await createHarness({ standalone: true });
      await change(harness, "twelve-before-reset", { codex: 12 });
      await send(harness, "first-before-reset");
      await harness.markThreadReady(threadId, "2026-01-01T00:00:02.000Z");
      harness.getCapabilities.mockImplementation(() =>
        Effect.succeed({
          sessionModelSwitch: "in-session",
          liveSteer: "supported",
          subagentConcurrency: false,
        }),
      );
      await change(harness, "unsupported-inheritance-reset", {});
      await send(harness, "unsupported-reset-send");
      expect(harness.startSession).toHaveBeenCalledTimes(1);
      expect(harness.sendTurn).toHaveBeenCalledTimes(2);
      expect(harness.stopSession).not.toHaveBeenCalled();
      expect(harness.runtimeSessions[0]?.maxConcurrentSubagents).toBe(12);
      expect((await harness.readThreadDetail(threadId))?.subagentLimits).toEqual({});
    });

    it("does not restart running root work to apply a newly saved limit", async () => {
      const harness = await createHarness({ standalone: true, liveSteer: "supported" });
      await harness.setRunningCodexTurn(asTurnId("busy-root"), "2026-01-01T00:00:01.000Z");
      await change(harness, "busy-limit-change", { codex: 2 });
      expect(harness.startSession).not.toHaveBeenCalled();
      expect(harness.stopSession).not.toHaveBeenCalled();
      expect((await harness.readThreadDetail(threadId))?.subagentLimits).toEqual({ codex: 2 });
    });
  });

  describe("turn preparation failures", () => {
    const threadId = ThreadId.make("thread-1");
    const send = (harness: Awaited<ReturnType<typeof createHarness>>) =>
      Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("preparation-start"),
          threadId,
          message: {
            messageId: asMessageId("preparation-message"),
            role: "user",
            text: "Hello",
            attachments: [],
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          titleSeed: "Thread",
          createdAt: "2026-01-01T00:00:01.000Z",
        }),
      );
    const waitForFailure = (harness: Awaited<ReturnType<typeof createHarness>>) =>
      waitFor(
        async () =>
          (await harness.readThreadDetail(threadId))?.activities.some(
            (activity) => activity.kind === "provider.turn.start.failed",
          ) === true,
      );

    it("settles invalid standalone storage before starting a provider or title request", async () => {
      const harness = await createHarness({ standalone: true });
      const root = path.join(path.dirname(harness.stateDir), "standalone-workspaces");
      // A regular file is a deterministic rejected directory on every host;
      // this fixture does not require symlink privileges or live providers.
      fs.writeFileSync(root, "not a workspace");
      await send(harness);
      await waitForFailure(harness);
      await harness.drain();
      const thread = await harness.readThreadDetail(threadId);
      expect(thread?.session).toMatchObject({ status: "ready", activeTurnId: null });
      expect(thread?.session?.lastError).toContain("Standalone chat directory is unavailable.");
      expect(thread?.session?.lastError).not.toContain(root);
      expect(harness.startSession).not.toHaveBeenCalled();
      expect(harness.sendTurn).not.toHaveBeenCalled();
      expect(harness.generateThreadTitle).not.toHaveBeenCalled();
    });

    it("reports an unexpected preparation defect without exposing its private cause", async () => {
      const harness = await createHarness({
        beforeProjectRead: Effect.fail(
          new FixturePreparationFailure({ message: "secret filesystem path /private/account" }),
        ),
      });
      await send(harness);
      await waitForFailure(harness);
      await harness.drain();
      const thread = await harness.readThreadDetail(threadId);
      expect(thread?.session).toMatchObject({
        status: "ready",
        activeTurnId: null,
        lastError: "Cafe Code could not prepare this turn. No message was sent to the provider.",
      });
      expect(encodeJsonString(thread?.activities)).not.toContain("/private/account");
      expect(harness.startSession).not.toHaveBeenCalled();
      expect(harness.sendTurn).not.toHaveBeenCalled();
    });

    it("redacts unexpected provider-initialization defects through the ordinary failure path", async () => {
      const harness = await createHarness();
      harness.startSession.mockImplementationOnce(() =>
        Effect.die(new Error("private initialization /secret/account")),
      );
      await send(harness);
      await waitForFailure(harness);
      await harness.drain();
      const thread = await harness.readThreadDetail(threadId);
      expect(thread?.session).toMatchObject({
        status: "ready",
        activeTurnId: null,
        lastError:
          "Cafe Code could not start this turn. Check the provider connection before trying again.",
      });
      expect(encodeJsonString(thread?.activities)).not.toContain("/secret/account");
      expect(harness.startSession).toHaveBeenCalledTimes(1);
      expect(harness.sendTurn).not.toHaveBeenCalled();
    });

    it("surfaces unconfirmed Codex idle draining refusal on turn start", async () => {
      const harness = await createHarness();
      harness.startSession.mockImplementationOnce(() =>
        Effect.fail(
          new ProviderValidationError({
            operation: "ProviderDaemonRemoteProviderService.startSession",
            issue:
              "The previous Codex session could not confirm it was idle. No replacement was started.",
          }),
        ),
      );
      await send(harness);
      await waitForFailure(harness);
      await harness.drain();
      const thread = await harness.readThreadDetail(threadId);
      expect(thread?.session).toMatchObject({
        status: "ready",
        activeTurnId: null,
        lastError:
          "The previous Codex session could not confirm it was idle. No replacement was started.",
      });
      const failedActivity = thread?.activities.find(
        (activity) => activity.kind === "provider.turn.start.failed",
      );
      expect(failedActivity?.payload).toMatchObject({
        detail:
          "The previous Codex session could not confirm it was idle. No replacement was started.",
      });
      expect(harness.sendTurn).not.toHaveBeenCalled();
    });

    it.each([
      {
        issue: `Thread '${threadId}' still has an active session on a draining provider daemon.`,
        expectedDetail:
          "This chat still has an active session on a restarting provider runtime. Wait for it to finish or stop it before switching providers.",
      },
      {
        issue: `Thread '${threadId}' has pending work on a draining provider daemon.`,
        expectedDetail:
          "This chat still has pending work on a restarting provider runtime. Wait for it to finish or stop it before switching providers.",
      },
    ])(
      "surfaces fixed draining-handoff guidance without exposing threadId ($expectedDetail)",
      async ({ issue, expectedDetail }) => {
        const harness = await createHarness();
        harness.startSession.mockImplementationOnce(() =>
          Effect.fail(
            new ProviderValidationError({
              operation: "ProviderDaemonRemoteProviderService.startSession",
              issue,
            }),
          ),
        );
        await send(harness);
        await waitForFailure(harness);
        await harness.drain();
        const thread = await harness.readThreadDetail(threadId);
        expect(thread?.session).toMatchObject({
          status: "ready",
          activeTurnId: null,
          lastError: expectedDetail,
        });
        expect(thread?.session?.lastError).not.toContain(threadId);
        const failedActivity = thread?.activities.find(
          (activity) => activity.kind === "provider.turn.start.failed",
        );
        expect(failedActivity?.payload).toMatchObject({
          detail: expectedDetail,
        });
        expect(encodeJsonString(failedActivity?.payload)).not.toContain(threadId);
        expect(harness.sendTurn).not.toHaveBeenCalled();
      },
    );

    it("keeps arbitrary ProviderValidationError issues redacted on turn start", async () => {
      const harness = await createHarness();
      harness.startSession.mockImplementationOnce(() =>
        Effect.fail(
          new ProviderValidationError({
            operation: "ProviderService.startSession",
            issue: "Invalid prompt payload /secret/account",
          }),
        ),
      );
      await send(harness);
      await waitForFailure(harness);
      await harness.drain();
      const thread = await harness.readThreadDetail(threadId);
      expect(thread?.session).toMatchObject({
        status: "ready",
        activeTurnId: null,
        lastError:
          "Cafe Code could not start this turn. Check the provider connection before trying again.",
      });
      expect(encodeJsonString(thread?.activities)).not.toContain("/secret/account");
      expect(harness.sendTurn).not.toHaveBeenCalled();
    });

    it.each(["running", "stopped"] as const)(
      "does not overwrite newer %s state after delayed preparation fails",
      async (state) => {
        const entered = Effect.runSync(Deferred.make<void>());
        const release = Effect.runSync(Deferred.make<void>());
        const harness = await createHarness({
          beforeProjectRead: Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.andThen(
              Effect.fail(
                new FixturePreparationFailure({ message: "delayed preparation failure" }),
              ),
            ),
          ),
        });
        await send(harness);
        await Effect.runPromise(Deferred.await(entered));
        if (state === "running") {
          await harness.setRunningCodexTurn(
            asTurnId("new-native-turn"),
            "2026-01-01T00:00:02.000Z",
          );
        } else {
          const session = (await harness.readThreadDetail(threadId))!.session!;
          await Effect.runPromise(
            harness.engine.dispatch({
              type: "thread.session.set",
              commandId: CommandId.make("newer-stopped-state"),
              threadId,
              session: {
                ...session,
                status: "stopped",
                lastError: null,
                updatedAt: "2026-01-01T00:00:02.000Z",
              },
              createdAt: "2026-01-01T00:00:02.000Z",
            }),
          );
        }
        await Effect.runPromise(Deferred.succeed(release, undefined));
        await harness.drain();
        const thread = await harness.readThreadDetail(threadId);
        expect(thread?.session?.status).toBe(state);
        expect(thread?.session?.lastError).toBeNull();
        expect(
          thread?.activities.some((activity) => activity.kind === "provider.turn.start.failed"),
        ).toBe(false);
        expect(harness.sendTurn).not.toHaveBeenCalled();
      },
    );

    it("rejects a failure publication when Stop commits after its last observation", async () => {
      const entered = Effect.runSync(Deferred.make<void>());
      const release = Effect.runSync(Deferred.make<void>());
      const harness = await createHarness({
        beforeProjectRead: Effect.fail(
          new FixturePreparationFailure({ message: "preparation rejected" }),
        ),
        beforeTurnStartFailureDispatch: Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
        ),
      });
      await send(harness);
      await Effect.runPromise(Deferred.await(entered));
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.stop",
          commandId: CommandId.make("stop-racing-failure-publication"),
          threadId,
          createdAt: "2026-01-01T00:00:02.000Z",
        }),
      );
      await Effect.runPromise(Deferred.succeed(release, undefined));
      await harness.drain();
      const thread = await harness.readThreadDetail(threadId);
      expect(thread?.session).toMatchObject({ status: "stopped", lastError: null });
      expect(
        thread?.activities.some((activity) => activity.kind === "provider.turn.start.failed"),
      ).toBe(false);
      expect(harness.startSession).not.toHaveBeenCalled();
      expect(harness.sendTurn).not.toHaveBeenCalled();
    });

    it("preserves a durable Stop when delayed standalone preparation fails", async () => {
      const harness = await createHarness({ standalone: true });
      const root = path.join(path.dirname(harness.stateDir), "standalone-workspaces");
      const original = vi.mocked(fsPromises.lstat).getMockImplementation()!;
      const blocked: Array<(error: Error) => void> = [];
      const lstat = vi
        .mocked(fsPromises.lstat)
        .mockImplementation((...args: Parameters<typeof fsPromises.lstat>) =>
          args[0] === root
            ? new Promise((_resolve, reject) => {
                blocked.push(reject);
              })
            : original(...args),
        );
      try {
        await send(harness);
        await waitFor(() => blocked.length >= 2);
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.session.stop",
            commandId: CommandId.make("stop-pending-preparation"),
            threadId,
            createdAt: "2026-01-01T00:00:02.000Z",
          }),
        );
        for (const reject of blocked) reject(new Error("workspace unavailable after Stop"));
        await harness.drain();
        const thread = await harness.readThreadDetail(threadId);
        expect(thread?.session?.status).toBe("stopped");
        expect(thread?.session?.lastError).toBeNull();
        expect(
          thread?.activities.some((activity) => activity.kind === "provider.turn.start.failed"),
        ).toBe(false);
        expect(harness.startSession).not.toHaveBeenCalled();
        expect(harness.sendTurn).not.toHaveBeenCalled();
      } finally {
        for (const reject of blocked) reject(new Error("test cleanup"));
        lstat.mockImplementation(original);
      }
    });

    it("bounds local workspace preparation without starting or replaying a provider request", async () => {
      const clockScope = await Effect.runPromise(Scope.make());
      testClockScope = clockScope;
      const clock = await Effect.runPromise(TestClock.make().pipe(Scope.provide(clockScope)));
      await Effect.runPromise(
        clock.setTime(Date.parse("2026-01-01T00:00:01.000Z")).pipe(Scope.provide(clockScope)),
      );
      const harness = await createHarness({
        standalone: true,
        testClock: {
          ...clock,
          adjust: (duration) => clock.adjust(duration).pipe(Scope.provide(clockScope)),
          setTime: (timestamp) => clock.setTime(timestamp).pipe(Scope.provide(clockScope)),
        },
      });
      const root = path.join(path.dirname(harness.stateDir), "standalone-workspaces");
      const original = vi.mocked(fsPromises.lstat).getMockImplementation()!;
      let blocked = 0;
      const lstat = vi
        .mocked(fsPromises.lstat)
        .mockImplementation((...args: Parameters<typeof fsPromises.lstat>) => {
          if (args[0] === root) {
            blocked++;
            return new Promise(() => {});
          }
          return original(...args);
        });
      try {
        await send(harness);
        // Both the optional metadata lane and the required session lane must
        // have entered their independently bounded local preparation before
        // advancing the clock; an earlier jump would start the second lane's
        // deadline after the simulated time jump instead of expiring it.
        await waitFor(() => blocked >= 2);
        await Effect.runPromise(clock.adjust("15 seconds").pipe(Scope.provide(clockScope)));
        await waitForFailure(harness);
        await harness.drain();
        const thread = await harness.readThreadDetail(threadId);
        expect(thread?.session).toMatchObject({ status: "ready", activeTurnId: null });
        expect(
          thread?.activities.find((activity) => activity.kind === "provider.turn.start.failed")
            ?.payload,
        ).toMatchObject({ startupFailureCategory: "standalone-workspace-timeout" });
        expect(thread?.session?.lastError).toContain(
          "Preparing the standalone chat directory timed out.",
        );
        expect(harness.startSession).not.toHaveBeenCalled();
        expect(harness.sendTurn).not.toHaveBeenCalled();
      } finally {
        lstat.mockImplementation(original);
      }
    });
  });

  it("starts a standalone turn without any project using stable private cwd and explicit empty roots", async () => {
    const harness = await createHarness({ standalone: true });
    const threadId = ThreadId.make("thread-1");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("standalone-first-send"),
        threadId,
        message: {
          messageId: asMessageId("standalone-message"),
          role: "user",
          text: "Hello",
          attachments: [],
        },
        runtimeMode: "full-access",
        interactionMode: "default",
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await harness.drain();
    const request = harness.startSession.mock.calls[0]?.[1] as {
      cwd: string;
      additionalDirectories: readonly string[];
      runtimeMode: string;
    };
    expect(request.runtimeMode).toBe("full-access");
    expect(request.additionalDirectories).toEqual([]);
    expect(path.dirname(request.cwd)).toBe(
      path.join(path.dirname(harness.stateDir), "standalone-workspaces"),
    );
    expect(fs.statSync(request.cwd).isDirectory()).toBe(true);
    expect((await harness.readModel()).projects).toEqual([]);
    expect((await harness.readThreadDetail(threadId))?.projectId).toBeNull();
  });

  it.each(["detach", "revoke-roots"] as const)(
    "rebinds %s only on the next explicit turn and explicitly revokes stale roots",
    async (change) => {
      const harness = await createHarness();
      const threadId = ThreadId.make("thread-1");
      const instance = ProviderInstanceId.make("codex");
      const resumeCursor = { opaque: "existing-native-conversation" };
      harness.runtimeSessions.push({
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: instance,
        status: "ready",
        runtimeMode: "full-access",
        threadId,
        cwd: "/tmp/provider-project",
        additionalDirectories: ["/former-additional-root"],
        resumeCursor,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      });
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make(`seed-idle-${change}`),
          threadId,
          session: {
            threadId,
            status: "ready",
            providerName: "codex",
            providerInstanceId: instance,
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
          createdAt: "2026-01-01T00:00:00.000Z",
        }),
      );
      await Effect.runPromise(
        harness.engine.dispatch(
          change === "detach"
            ? {
                type: "thread.meta.update",
                commandId: CommandId.make("detach-idle-chat"),
                threadId,
                projectId: null,
              }
            : {
                type: "project.meta.update",
                commandId: CommandId.make("revoke-project-roots"),
                projectId: asProjectId("project-1"),
                additionalWorkspaceRoots: [],
              },
        ),
      );
      await harness.drain();
      expect(harness.startSession).not.toHaveBeenCalled();
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(`explicit-next-${change}`),
          threadId,
          message: {
            messageId: asMessageId(`explicit-message-${change}`),
            role: "user",
            text: "Continue",
            attachments: [],
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          createdAt: "2026-01-01T00:00:01.000Z",
        }),
      );
      await waitFor(() => harness.sendTurn.mock.calls.length === 1);
      await harness.drain();
      expect(harness.startSession).toHaveBeenCalledTimes(1);
      const request = harness.startSession.mock.calls[0]?.[1] as {
        cwd: string;
        additionalDirectories: readonly string[];
        resumeCursor: unknown;
      };
      expect(request.additionalDirectories).toEqual([]);
      expect(request.resumeCursor).toEqual(resumeCursor);
      if (change === "detach")
        expect(path.dirname(request.cwd)).toBe(
          path.join(path.dirname(harness.stateDir), "standalone-workspaces"),
        );
      else expect(request.cwd).toBe("/tmp/provider-project");
    },
  );

  describe("exact Codex transient-root continuation", () => {
    const threadId = ThreadId.make("thread-1");
    const failedRoot = TurnId.make("transient-failed-original");
    const runtimeId = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000142");
    const instanceId = ProviderInstanceId.make("codex");
    const originalText = "Do the authorized work once; never replay this original prompt.";
    type ProjectedNativePolicy = Partial<
      Pick<
        ProviderSession,
        "codexContextWindowOverride" | "codexAutoCompactTokenLimit" | "maxConcurrentSubagents"
      >
    >;

    async function makeClock(): Promise<TestClock.TestClock> {
      const scope = await Effect.runPromise(Scope.make());
      testClockScope = scope;
      const clock = await Effect.runPromise(TestClock.make().pipe(Scope.provide(scope)));
      await Effect.runPromise(
        clock.setTime(Date.parse("2026-01-01T00:00:10.000Z")).pipe(Scope.provide(scope)),
      );
      return {
        ...clock,
        adjust: (duration) => clock.adjust(duration).pipe(Scope.provide(scope)),
        setTime: (timestamp) => clock.setTime(timestamp).pipe(Scope.provide(scope)),
      };
    }

    async function recordFailure(
      harness: Awaited<ReturnType<typeof createHarness>>,
      root = failedRoot,
      startBeforeMarker = false,
      observedAt?: string,
      projectedPolicy?: ProjectedNativePolicy,
    ) {
      const at =
        observedAt ??
        DateTime.formatIso(
          DateTime.makeUnsafe(
            Date.parse("2026-01-01T00:00:04.000Z") + harness.sendTurn.mock.calls.length * 1000,
          ),
        );
      const owningRuntimeId =
        harness.runtimeSessions.find((session) => session.threadId === threadId)
          ?.subagentRuntimeId ?? runtimeId;
      await harness.setRunningCodexTurn(root, at);
      for (const status of ["error", "ready"] as const)
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make(`server:failed-${status}-${root}`),
            threadId,
            session: {
              threadId,
              status,
              providerName: "codex",
              providerInstanceId: instanceId,
              subagentRuntimeId: owningRuntimeId,
              ...projectedPolicy,
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: "Temporary provider failure",
              updatedAt: at,
            },
            createdAt: at,
          }),
        );
      harness.runtimeSessions.splice(0, harness.runtimeSessions.length, {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: instanceId,
        subagentRuntimeId: owningRuntimeId,
        status: "ready",
        threadId,
        runtimeMode: "full-access",
        model: "gpt-5-codex",
        modelSelection: { instanceId, model: "gpt-5-codex" },
        resumeCursor: { opaque: "existing-native-context" },
        lastError: "Temporary provider failure",
        codexRootTurnFailure: {
          turnId: root,
          providerThreadId: "private-native-root",
          observedAt: at,
          category: "transport",
        },
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: at,
      });
      if (startBeforeMarker) await harness.startReactor();
      return Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make(`server:transient-failure-${root}`),
          threadId,
          activity: {
            id: EventId.make(`transient-failure-${root}`),
            kind: "runtime.warning",
            tone: "info",
            summary: "Codex will retry temporary failure",
            turnId: root,
            payload: buildCodexTransientFailureMarkerPayload({
              providerInstanceId: instanceId,
              subagentRuntimeId: owningRuntimeId,
              sessionUpdatedAt: at,
            }),
            createdAt: at,
          },
          createdAt: at,
        }),
      );
    }

    async function seed(
      harness: Awaited<ReturnType<typeof createHarness>>,
      startBeforeMarker = true,
      projectedPolicy?: ProjectedNativePolicy,
    ) {
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-original-before-transient"),
          threadId,
          message: {
            messageId: MessageId.make("original-before-transient"),
            role: "user",
            text: originalText,
            attachments: [],
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          createdAt: "2026-01-01T00:00:01.000Z",
        }),
      );
      // Old materialization proof belongs to the failed owner's initial
      // publication. A later ordinary ready publication would retire the new
      // pending recovery input before its authenticated ACK can bind it.
      return recordFailure(harness, failedRoot, startBeforeMarker, undefined, projectedPolicy);
    }

    async function waitForAcceptedReplacement(
      harness: Awaited<ReturnType<typeof createHarness>>,
      turnId: TurnId,
      previousRuntimeId: SubagentRuntimeId,
    ) {
      const transition = harness.recoveryTransitions.at(-1)!;
      expect(transition.previous.subagentRuntimeId).toBe(previousRuntimeId);
      expect(transition.replacement.subagentRuntimeId).not.toBe(previousRuntimeId);
      expect(transition.replacement.resumeCursor).toEqual({ opaque: "existing-native-context" });
      const replacementRuntimeId = transition.replacement.subagentRuntimeId!;
      // A successful fake provider effect is distinct from the subsequent ACK
      // projection. Observe that exact owning generation's committed running
      // turn before manufacturing any native terminal state.
      await waitFor(async () => {
        const detail = await harness.readThreadDetail(threadId);
        return (
          detail?.session?.status === "running" &&
          detail.session.activeTurnId === turnId &&
          detail.session.subagentRuntimeId === replacementRuntimeId &&
          detail.latestTurn?.turnId === turnId &&
          detail.latestTurn.state === "running"
        );
      });
      const receipts = await Effect.runPromise(harness.sql<{
        readonly previousRuntimeId: string;
        readonly runtimeId: string;
        readonly commitment: string;
      }>`SELECT json_extract(payload_json, '$.activity.payload.previousSubagentRuntimeId') AS "previousRuntimeId",
        json_extract(payload_json, '$.activity.payload.subagentRuntimeId') AS "runtimeId",
        json_extract(payload_json, '$.activity.payload.nativeConversationCommitment') AS commitment
        FROM orchestration_events WHERE command_id = ${codexTransientAcceptanceCommandId(threadId, turnId)}`);
      expect(receipts).toEqual([
        {
          previousRuntimeId,
          runtimeId: replacementRuntimeId,
          commitment: codexRecoveryConversationCommitment({
            threadId,
            providerInstanceId: instanceId,
            providerThreadId: "private-native-root",
          }),
        },
      ]);
      return replacementRuntimeId;
    }

    async function waitForIntent(harness: Awaited<ReturnType<typeof createHarness>>, count = 1) {
      await waitFor(async () => {
        const rows = await Effect.runPromise(harness.sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM orchestration_codex_transient_recovery_intents WHERE source_kind = 'intent'`);
        return rows[0]?.count === count;
      });
      await harness.drain();
    }

    async function failedCompletedAt(harness: Awaited<ReturnType<typeof createHarness>>) {
      const rows = await Effect.runPromise(harness.sql<{ readonly completedAt: string | null }>`
        SELECT completed_at AS "completedAt" FROM projection_turns
        WHERE thread_id = ${threadId} AND turn_id = ${failedRoot}`);
      return rows[0]?.completedAt;
    }

    async function startIndependentThread(harness: Awaited<ReturnType<typeof createHarness>>) {
      const secondThread = ThreadId.make("independent-thread");
      const secondMessage = MessageId.make("independent-message");
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-independent-thread"),
          threadId: secondThread,
          projectId: asProjectId("project-1"),
          title: "Independent thread",
          modelSelection: { instanceId, model: "gpt-5-codex" },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "full-access",
          branch: null,
          worktreePath: null,
          createdAt: "2026-01-01T00:00:11.000Z",
        }),
      );
      const observed = harness.observeNextProviderTurn(secondMessage, {
        threadId: secondThread,
        opening: true,
      });
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-independent-turn"),
          threadId: secondThread,
          message: {
            messageId: secondMessage,
            role: "user",
            text: "Independent authorized work",
            attachments: [],
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          createdAt: "2026-01-01T00:00:11.000Z",
        }),
      );
      // The observer owns original opening/paid-effect completion and the
      // exact committed running turn, not only a mock invocation or drain.
      await observed.waitForRunning();
      return secondThread;
    }

    it.each(["preparing", "retryable"] as const)(
      "lets another chat start while the first recovery is %s",
      async (state) => {
        const clock = await makeClock();
        const harness = await createHarness({ startReactor: false, testClock: clock });
        harness.prepareFailedRootRecovery.mockImplementation((request) =>
          Effect.succeed({
            threadId: request.request.threadId,
            attemptId: request.attemptId,
            requestCommitment: codexFailedRootPreparationCommitment(
              request.attemptId,
              request.request,
            ),
            preparationSequence: request.preparationSequence,
            ...(state === "preparing"
              ? { state: "preparing" as const, phase: "opening" as const }
              : {
                  state: "retryable" as const,
                  phase: "retired" as const,
                  category: "transport" as const,
                  continuationToken: "b".repeat(64),
                }),
          }),
        );
        await seed(harness);
        await waitForIntent(harness);
        await Effect.runPromise(clock.adjust(1000));
        await waitFor(() => harness.prepareFailedRootRecovery.mock.calls.length === 1);
        // No further clock advancement and no Stop of A: B's actual accepted
        // work must not depend on A's private polling or recovery backoff.
        const secondThread = await startIndependentThread(harness);
        expect(harness.prepareFailedRootRecovery).toHaveBeenCalledTimes(1);
        expect(
          harness.sendTurn.mock.calls.filter(([request]) => request.threadId === threadId),
        ).toHaveLength(0);
        expect(
          harness.sendTurn.mock.calls.filter(([request]) => request.threadId === secondThread),
        ).toHaveLength(1);
      },
    );

    it("keeps another chat runnable while Stop cleanup orders the first chat's newer input", async () => {
      const clock = await makeClock();
      const harness = await createHarness({ startReactor: false, testClock: clock });
      const cancelEntered = Effect.runSync(Deferred.make<void>());
      const cancelReleased = Effect.runSync(Deferred.make<void>());
      const cancelClosed = Effect.runSync(Deferred.make<void>());
      const stopped = Effect.runSync(Deferred.make<void>());
      const opened = Effect.runSync(Deferred.make<ProviderSession>());
      const accepted = Effect.runSync(Deferred.make<ProviderTurnStartResult>());
      await harness.addFixtureFinalizer(Deferred.succeed(cancelReleased, undefined));
      const newerMessage = MessageId.make("same-chat-input-after-held-cancel");
      const order: string[] = [];
      harness.prepareFailedRootRecovery.mockImplementation((request) =>
        Effect.succeed({
          threadId: request.request.threadId,
          attemptId: request.attemptId,
          requestCommitment: codexFailedRootPreparationCommitment(
            request.attemptId,
            request.request,
          ),
          preparationSequence: request.preparationSequence,
          state: "preparing",
          phase: "opening",
        }),
      );
      const originalCancel = harness.cancelFailedRootRecovery.getMockImplementation()!;
      harness.cancelFailedRootRecovery.mockImplementation((request) =>
        Deferred.succeed(cancelEntered, undefined).pipe(
          Effect.andThen(Deferred.await(cancelReleased)),
          Effect.andThen(originalCancel(request)),
          Effect.tap(() => Effect.sync(() => order.push("cancel-closed"))),
          Effect.tap(() => Deferred.succeed(cancelClosed, undefined)),
          Effect.uninterruptible,
        ),
      );
      const originalStop = harness.stopSession.getMockImplementation()!;
      harness.stopSession.mockImplementation((request) =>
        originalStop(request).pipe(
          Effect.tap(() => {
            if ((request as { readonly threadId?: ThreadId }).threadId !== threadId)
              return Effect.void;
            return Effect.sync(() => order.push("stopped")).pipe(
              Effect.andThen(Deferred.succeed(stopped, undefined)),
            );
          }),
        ),
      );
      const originalStart = harness.startSession.getMockImplementation()!;
      const originalSend = harness.sendTurn.getMockImplementation()!;
      try {
        await seed(harness);
        await waitForIntent(harness);
        await Effect.runPromise(clock.adjust(1000));
        await waitFor(() => harness.prepareFailedRootRecovery.mock.calls.length === 1);
        harness.startSession.mockImplementation((requestedThreadId, request) =>
          originalStart(requestedThreadId, request).pipe(
            Effect.tap((session) =>
              requestedThreadId === threadId
                ? Effect.sync(() => order.push("opened")).pipe(
                    Effect.andThen(Deferred.succeed(opened, session)),
                  )
                : Effect.void,
            ),
          ),
        );
        harness.sendTurn.mockImplementation((request) =>
          originalSend(request).pipe(
            Effect.tap((turn) =>
              request.threadId === threadId && request.messageId === newerMessage
                ? Effect.sync(() => order.push("accepted")).pipe(
                    Effect.andThen(Deferred.succeed(accepted, turn)),
                  )
                : Effect.void,
            ),
          ),
        );
        // Install the filtered observers before either durable control.
        // B may interleave without consuming A's opening/acceptance receipt.
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.session.stop",
            commandId: CommandId.make("stop-before-held-private-cleanup"),
            threadId,
            createdAt: "2026-01-01T00:00:12.000Z",
          }),
        );
        await harness.awaitOwnedObserver(Deferred.await(cancelEntered));
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.turn.start",
            commandId: CommandId.make("input-behind-held-private-cleanup"),
            threadId,
            message: {
              messageId: newerMessage,
              role: "user",
              text: "New authorized input after Stop",
              attachments: [],
            },
            runtimeMode: "full-access",
            interactionMode: "default",
            createdAt: "2026-01-01T00:00:13.000Z",
          }),
        );
        const secondThread = await startIndependentThread(harness);
        expect(await Effect.runPromise(Deferred.isDone(cancelClosed))).toBe(false);
        expect(await Effect.runPromise(Deferred.isDone(stopped))).toBe(false);
        expect(await Effect.runPromise(Deferred.isDone(opened))).toBe(false);
        expect(await Effect.runPromise(Deferred.isDone(accepted))).toBe(false);
        expect(
          harness.sendTurn.mock.calls.filter(([request]) => request.threadId === threadId),
        ).toHaveLength(0);
        expect(
          harness.sendTurn.mock.calls.filter(([request]) => request.threadId === secondThread),
        ).toHaveLength(1);
        expect(order).toEqual([]);
        await Effect.runPromise(Deferred.succeed(cancelReleased, undefined));
        await harness.awaitOwnedObserver(Deferred.await(cancelClosed));
        await harness.awaitOwnedObserver(Deferred.await(stopped));
        expect((await harness.awaitOwnedObserver(Deferred.await(opened))).threadId).toBe(threadId);
        const turn = await harness.awaitOwnedObserver(Deferred.await(accepted));
        await waitFor(async () => {
          const detail = await harness.readThreadDetail(threadId);
          return (
            detail?.session?.status === "running" &&
            detail.session.activeTurnId === turn.turnId &&
            detail.latestTurn?.turnId === turn.turnId &&
            detail.latestTurn.state === "running"
          );
        });
        await harness.drain();
        expect(order).toEqual(["cancel-closed", "stopped", "opened", "accepted"]);
        expect(harness.cancelFailedRootRecovery).toHaveBeenCalledTimes(1);
        const preparation = harness.prepareFailedRootRecovery.mock.calls[0]![0];
        expect(harness.cancelFailedRootRecovery.mock.calls[0]![0]).toEqual({
          threadId,
          attemptId: preparation.attemptId,
          requestCommitment: codexFailedRootPreparationCommitment(
            preparation.attemptId,
            preparation.request,
          ),
        });
        expect(harness.stopSession).toHaveBeenCalledTimes(1);
        const requests = harness.sendTurn.mock.calls.filter(
          ([request]) => request.threadId === threadId,
        );
        expect(requests).toHaveLength(1);
        expect(requests[0]![0]).toMatchObject({
          messageId: newerMessage,
          input: "New authorized input after Stop",
        });
        expect(requests[0]![0]).not.toHaveProperty("preparedFailedRootRecovery");
        expect(requests[0]![0]).not.toHaveProperty("expectedFailedRoot");
      } finally {
        await Effect.runPromise(Deferred.succeed(cancelReleased, undefined));
      }
    });

    it("never pays a late prepared handoff after durable Stop while another chat progresses", async () => {
      const clock = await makeClock();
      const harness = await createHarness({ startReactor: false, testClock: clock });
      const preparedEntered = Effect.runSync(Deferred.make<void>());
      const preparedReleased = Effect.runSync(Deferred.make<void>());
      const preparedReturned = Effect.runSync(Deferred.make<void>());
      const cancelClosed = Effect.runSync(Deferred.make<void>());
      const stopped = Effect.runSync(Deferred.make<void>());
      await harness.addFixtureFinalizer(Deferred.succeed(preparedReleased, undefined));
      const originalPrepare = harness.prepareFailedRootRecovery.getMockImplementation()!;
      harness.prepareFailedRootRecovery.mockImplementation((request) =>
        originalPrepare(request).pipe(
          Effect.tap(() => Deferred.succeed(preparedEntered, undefined)),
          Effect.tap(() => Deferred.await(preparedReleased)),
          Effect.tap(() => Deferred.succeed(preparedReturned, undefined)),
          Effect.uninterruptible,
        ),
      );
      const originalCancel = harness.cancelFailedRootRecovery.getMockImplementation()!;
      harness.cancelFailedRootRecovery.mockImplementation((request) =>
        originalCancel(request).pipe(Effect.tap(() => Deferred.succeed(cancelClosed, undefined))),
      );
      const originalStop = harness.stopSession.getMockImplementation()!;
      harness.stopSession.mockImplementation((request) =>
        originalStop(request).pipe(
          Effect.tap(() =>
            (request as { readonly threadId?: ThreadId }).threadId === threadId
              ? Deferred.succeed(stopped, undefined)
              : Effect.void,
          ),
        ),
      );
      try {
        await seed(harness);
        await waitForIntent(harness);
        await Effect.runPromise(clock.adjust(1000));
        await harness.awaitOwnedObserver(Deferred.await(preparedEntered));
        expect(harness.recoveryTransitions).toHaveLength(1);
        expect(harness.sendTurn).not.toHaveBeenCalled();
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.session.stop",
            commandId: CommandId.make("stop-before-late-prepared-handoff"),
            threadId,
            createdAt: "2026-01-01T00:00:12.000Z",
          }),
        );
        const secondThread = await startIndependentThread(harness);
        expect(await Effect.runPromise(Deferred.isDone(preparedReturned))).toBe(false);
        expect(await Effect.runPromise(Deferred.isDone(stopped))).toBe(false);
        expect(
          harness.sendTurn.mock.calls.filter(([request]) => request.threadId === threadId),
        ).toHaveLength(0);
        expect(
          harness.sendTurn.mock.calls.filter(([request]) => request.threadId === secondThread),
        ).toHaveLength(1);
        await Effect.runPromise(Deferred.succeed(preparedReleased, undefined));
        await harness.awaitOwnedObserver(Deferred.await(preparedReturned));
        await harness.awaitOwnedObserver(Deferred.await(cancelClosed));
        await harness.awaitOwnedObserver(Deferred.await(stopped));
        await harness.drain();
        await Effect.runPromise(clock.adjust(120000));
        await harness.drain();
        expect(harness.prepareFailedRootRecovery).toHaveBeenCalledTimes(1);
        expect(harness.cancelFailedRootRecovery).toHaveBeenCalledTimes(1);
        const preparation = harness.prepareFailedRootRecovery.mock.calls[0]![0];
        expect(harness.cancelFailedRootRecovery.mock.calls[0]![0]).toEqual({
          threadId,
          attemptId: preparation.attemptId,
          requestCommitment: codexFailedRootPreparationCommitment(
            preparation.attemptId,
            preparation.request,
          ),
        });
        expect(harness.stopSession).toHaveBeenCalledTimes(1);
        expect(
          harness.sendTurn.mock.calls.filter(([request]) => request.threadId === threadId),
        ).toHaveLength(0);
        expect(await failedCompletedAt(harness)).toBe("2026-01-01T00:00:04.000Z");
      } finally {
        await Effect.runPromise(Deferred.succeed(preparedReleased, undefined));
      }
    });

    it("joins the actual paid child's held finalizer during scoped shutdown without advancing its ACK clock", async (context) => {
      const signal = context.signal;
      const paidEntered = Effect.runSync(Deferred.make<void>());
      const finalizerEntered = Effect.runSync(Deferred.make<void>());
      const finalizerReleased = Effect.runSync(Deferred.make<void>());
      const finalizerClosed = Effect.runSync(Deferred.make<void>());
      const release = () => {
        Deferred.doneUnsafe(finalizerReleased, Effect.void);
      };
      let closing: Promise<void> | undefined;
      signal.addEventListener("abort", release, { once: true });
      context.onTestFinished(async () => {
        release();
        await closing;
        signal.removeEventListener("abort", release);
      });
      const clock = await makeClock();
      const harness = await createHarness({ startReactor: false, testClock: clock });
      const fixtureScope = scope!;
      const fixtureRuntime = runtime!;
      let closed = false;
      const originalSend = harness.sendTurn.getMockImplementation()!;
      harness.sendTurn.mockImplementationOnce((request) =>
        originalSend(request).pipe(
          Effect.tap(() => Deferred.succeed(paidEntered, undefined)),
          // The fake provider effect has accepted this original call, but its
          // response and finalization remain independently owned by the child.
          Effect.andThen(Effect.never),
          Effect.ensuring(
            Deferred.succeed(finalizerEntered, undefined).pipe(
              Effect.andThen(Deferred.await(finalizerReleased)),
              Effect.andThen(Deferred.succeed(finalizerClosed, undefined)),
            ),
          ),
        ),
      );
      try {
        await seed(harness);
        await waitForIntent(harness);
        await Effect.runPromise(clock.adjust(1000));
        await harness.awaitOwnedObserver(Deferred.await(paidEntered));
        expect(harness.sendTurn).toHaveBeenCalledTimes(1);
        // The fixture subscription and observers have a separate scope from
        // the reactor's ManagedRuntime layer. Close both captured owners; the
        // latter owns the real coordinator, worker and paid child.
        closing = (async () => {
          await Effect.runPromise(Scope.close(fixtureScope, Exit.void));
          await fixtureRuntime.dispose();
          closed = true;
        })();
        void closing.catch(() => undefined);
        await Effect.runPromise(Deferred.await(finalizerEntered), { signal });
        expect(closed).toBe(false);
        expect(Effect.runSync(Deferred.isDone(finalizerClosed))).toBe(false);
        expect(harness.sendTurn).toHaveBeenCalledTimes(1);
        release();
        await closing;
        expect(closed).toBe(true);
        expect(Effect.runSync(Deferred.isDone(finalizerClosed))).toBe(true);
        expect(harness.sendTurn).toHaveBeenCalledTimes(1);
        // No TestClock advancement to the thirty-second paid deadline occurs
        // between actual entry, interruption, joined cleanup and shutdown.
      } finally {
        release();
        await closing;
        signal.removeEventListener("abort", release);
      }
    });

    it("cancels an actually prepared unsubmitted owner when its owning scope shuts down", async (context) => {
      const signal = context.signal;
      const preparedEntered = Effect.runSync(Deferred.make<void>());
      const preparedReleased = Effect.runSync(Deferred.make<void>());
      const ownerClosing = Effect.runSync(Deferred.make<void>());
      const cancelClosed = Effect.runSync(Deferred.make<void>());
      const release = () => {
        Deferred.doneUnsafe(preparedReleased, Effect.void);
      };
      let closing: Promise<void> | undefined;
      signal.addEventListener("abort", release, { once: true });
      context.onTestFinished(async () => {
        release();
        await closing;
        signal.removeEventListener("abort", release);
      });
      const clock = await makeClock();
      const harness = await createHarness({ startReactor: false, testClock: clock });
      const fixtureScope = scope!;
      const fixtureRuntime = runtime!;
      let closed = false;
      const originalPrepare = harness.prepareFailedRootRecovery.getMockImplementation()!;
      harness.prepareFailedRootRecovery.mockImplementation((request) =>
        Effect.gen(function* () {
          const owner = yield* Effect.serviceOption(Scope.Scope);
          if (Option.isNone(owner))
            return yield* Effect.die("Missing synthetic preparation owner scope");
          // Observe closure of the actual provider-effect owner, not merely the
          // unrelated fixture subscription. Register before acquiring a permit.
          yield* Scope.addFinalizer(owner.value, Deferred.succeed(ownerClosing, undefined));
          const prepared = yield* originalPrepare(request);
          yield* Deferred.succeed(preparedEntered, undefined);
          yield* Deferred.await(preparedReleased);
          return prepared;
        }).pipe(Effect.uninterruptible),
      );
      const originalCancel = harness.cancelFailedRootRecovery.getMockImplementation()!;
      harness.cancelFailedRootRecovery.mockImplementation((request) =>
        originalCancel(request).pipe(Effect.tap(() => Deferred.succeed(cancelClosed, undefined))),
      );
      try {
        await seed(harness);
        await waitForIntent(harness);
        await Effect.runPromise(clock.adjust(1000));
        await harness.awaitOwnedObserver(Deferred.await(preparedEntered));
        expect(harness.recoveryTransitions).toHaveLength(1);
        expect(harness.sendTurn).not.toHaveBeenCalled();
        const preparation = harness.prepareFailedRootRecovery.mock.calls[0]![0];
        closing = (async () => {
          await Effect.runPromise(Scope.close(fixtureScope, Exit.void));
          await fixtureRuntime.dispose();
          closed = true;
        })();
        void closing.catch(() => undefined);
        await Effect.runPromise(Deferred.await(ownerClosing), { signal });
        expect(closed).toBe(false);
        expect(harness.sendTurn).not.toHaveBeenCalled();
        release();
        await Effect.runPromise(Deferred.await(cancelClosed), { signal });
        await closing;
        expect(closed).toBe(true);
        expect(harness.prepareFailedRootRecovery).toHaveBeenCalledTimes(1);
        expect(harness.cancelFailedRootRecovery).toHaveBeenCalledTimes(1);
        expect(harness.cancelFailedRootRecovery.mock.calls[0]![0]).toEqual({
          threadId,
          attemptId: preparation.attemptId,
          requestCommitment: codexFailedRootPreparationCommitment(
            preparation.attemptId,
            preparation.request,
          ),
        });
        expect(harness.sendTurn).not.toHaveBeenCalled();
        // A prepared provider result was observed, but this fixture makes no
        // claim that a local worker handoff had already entered its queue.
      } finally {
        release();
        await closing;
        signal.removeEventListener("abort", release);
      }
    });

    it("keeps unexpected coordinator cleanup ahead of newer input without blocking another chat", async () => {
      const clock = await makeClock();
      const harness = await createHarness({ startReactor: false, testClock: clock });
      const cancelEntered = Effect.runSync(Deferred.make<void>());
      const cancelReleased = Effect.runSync(Deferred.make<void>());
      const cancelClosed = Effect.runSync(Deferred.make<void>());
      const accepted = Effect.runSync(Deferred.make<ProviderTurnStartResult>());
      const newerMessage = MessageId.make("input-after-unexpected-private-exit");
      const order: string[] = [];
      await harness.addFixtureFinalizer(Deferred.succeed(cancelReleased, undefined));
      harness.prepareFailedRootRecovery.mockImplementation((request) =>
        Effect.succeed({
          threadId: request.request.threadId,
          attemptId: request.attemptId,
          requestCommitment: "f".repeat(64),
          preparationSequence: request.preparationSequence,
          state: "preparing",
          phase: "opening",
        }),
      );
      const originalCancel = harness.cancelFailedRootRecovery.getMockImplementation()!;
      harness.cancelFailedRootRecovery.mockImplementation((request) =>
        Deferred.succeed(cancelEntered, undefined).pipe(
          Effect.andThen(Deferred.await(cancelReleased)),
          Effect.andThen(originalCancel(request)),
          Effect.tap(() => Effect.sync(() => order.push("cancel-closed"))),
          Effect.tap(() => Deferred.succeed(cancelClosed, undefined)),
          Effect.uninterruptible,
        ),
      );
      const originalSend = harness.sendTurn.getMockImplementation()!;
      harness.sendTurn.mockImplementation((request) =>
        originalSend(request).pipe(
          Effect.tap((turn) =>
            request.threadId === threadId && request.messageId === newerMessage
              ? Effect.sync(() => order.push("accepted")).pipe(
                  Effect.andThen(Deferred.succeed(accepted, turn)),
                )
              : Effect.void,
          ),
        ),
      );
      try {
        await seed(harness);
        await waitForIntent(harness);
        await Effect.runPromise(clock.adjust(1000));
        // The mismatched proof exits automatically, without any prior human Stop.
        await harness.awaitOwnedObserver(Deferred.await(cancelEntered));
        const preparation = harness.prepareFailedRootRecovery.mock.calls[0]![0];
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.turn.start",
            commandId: CommandId.make("input-during-unexpected-private-cleanup"),
            threadId,
            message: {
              messageId: newerMessage,
              role: "user",
              text: "New input after private recovery exit",
              attachments: [],
            },
            runtimeMode: "full-access",
            interactionMode: "default",
            createdAt: "2026-01-01T00:00:12.000Z",
          }),
        );
        const secondThread = await startIndependentThread(harness);
        expect(Effect.runSync(Deferred.isDone(cancelClosed))).toBe(false);
        expect(Effect.runSync(Deferred.isDone(accepted))).toBe(false);
        expect(
          harness.sendTurn.mock.calls.filter(([request]) => request.threadId === threadId),
        ).toHaveLength(0);
        expect(
          harness.sendTurn.mock.calls.filter(([request]) => request.threadId === secondThread),
        ).toHaveLength(1);
        expect(harness.stopSession).not.toHaveBeenCalled();
        expect(order).toEqual([]);
        await Effect.runPromise(Deferred.succeed(cancelReleased, undefined));
        await harness.awaitOwnedObserver(Deferred.await(cancelClosed));
        const turn = await harness.awaitOwnedObserver(Deferred.await(accepted));
        await waitFor(async () => {
          const detail = await harness.readThreadDetail(threadId);
          return (
            detail?.session?.status === "running" &&
            detail.session.activeTurnId === turn.turnId &&
            detail.latestTurn?.turnId === turn.turnId &&
            detail.latestTurn.state === "running"
          );
        });
        await harness.drain();
        expect(order).toEqual(["cancel-closed", "accepted"]);
        expect(harness.cancelFailedRootRecovery).toHaveBeenCalledTimes(1);
        expect(harness.cancelFailedRootRecovery.mock.calls[0]![0]).toEqual({
          threadId,
          attemptId: preparation.attemptId,
          requestCommitment: codexFailedRootPreparationCommitment(
            preparation.attemptId,
            preparation.request,
          ),
        });
        const requests = harness.sendTurn.mock.calls.filter(
          ([request]) => request.threadId === threadId,
        );
        expect(requests).toHaveLength(1);
        expect(requests[0]![0]).toMatchObject({
          messageId: newerMessage,
          input: "New input after private recovery exit",
        });
        expect(requests[0]![0]).not.toHaveProperty("preparedFailedRootRecovery");
        expect(harness.stopSession).not.toHaveBeenCalled();
      } finally {
        await Effect.runPromise(Deferred.succeed(cancelReleased, undefined));
      }
    });

    it("defers a later accepted-root recovery until the prior coordinator's exact cleanup closes", async () => {
      const clock = await makeClock();
      const harness = await createHarness({ startReactor: false, testClock: clock });
      const cancelEntered = Effect.runSync(Deferred.make<void>());
      const cancelReleased = Effect.runSync(Deferred.make<void>());
      const cancelClosed = Effect.runSync(Deferred.make<void>());
      const firstAccepted = Effect.runSync(Deferred.make<ProviderTurnStartResult>());
      const nextPreparation = Effect.runSync(
        Deferred.make<
          Parameters<NonNullable<ProviderServiceShape["prepareFailedRootRecovery"]>>[0]
        >(),
      );
      const order: string[] = [];
      await harness.addFixtureFinalizer(Deferred.succeed(cancelReleased, undefined));
      const originalPrepare = harness.prepareFailedRootRecovery.getMockImplementation()!;
      let preparationExecutions = 0;
      harness.prepareFailedRootRecovery.mockImplementation((request) =>
        Effect.suspend(() => {
          preparationExecutions += 1;
          if (preparationExecutions === 1) return originalPrepare(request);
          return Effect.succeed({
            threadId: request.request.threadId,
            attemptId: request.attemptId,
            requestCommitment: codexFailedRootPreparationCommitment(
              request.attemptId,
              request.request,
            ),
            preparationSequence: request.preparationSequence,
            state: "preparing" as const,
            phase: "opening" as const,
          }).pipe(
            Effect.tap(() => Effect.sync(() => order.push("prepared-next"))),
            Effect.tap(() => Deferred.succeed(nextPreparation, request)),
          );
        }),
      );
      const originalSend = harness.sendTurn.getMockImplementation()!;
      harness.sendTurn.mockImplementationOnce((request) =>
        originalSend(request).pipe(Effect.tap((turn) => Deferred.succeed(firstAccepted, turn))),
      );
      const originalCancel = harness.cancelFailedRootRecovery.getMockImplementation()!;
      let cancellationExecutions = 0;
      harness.cancelFailedRootRecovery.mockImplementation((request) =>
        Effect.suspend(() => {
          cancellationExecutions += 1;
          if (cancellationExecutions !== 1) return originalCancel(request);
          return Deferred.succeed(cancelEntered, undefined).pipe(
            Effect.andThen(Deferred.await(cancelReleased)),
            Effect.andThen(originalCancel(request)),
            Effect.tap(() => Effect.sync(() => order.push("cancel-closed"))),
            Effect.tap(() => Deferred.succeed(cancelClosed, undefined)),
            Effect.uninterruptible,
          );
        }),
      );
      const claimCount = async () => {
        const rows = await Effect.runPromise(harness.sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM orchestration_events
          WHERE stream_id = ${threadId} AND actor_kind = 'server'
            AND json_extract(payload_json, '$.activity.payload.recovery') IN (
              'codex-transient-continuation-attempted',
              'codex-transient-continuation-resubmit-attempted'
            )`);
        return rows[0]?.count;
      };
      try {
        await seed(harness);
        await waitForIntent(harness);
        await Effect.runPromise(clock.adjust(1000));
        const first = await harness.awaitOwnedObserver(Deferred.await(firstAccepted));
        const replacementRuntimeId = await waitForAcceptedReplacement(
          harness,
          first.turnId,
          runtimeId,
        );
        await harness.awaitOwnedObserver(Deferred.await(cancelEntered));
        expect(await claimCount()).toBe(1);
        // Manufacture terminal native observation only after the original fake
        // paid effect, immutable acceptance receipt and running projection agree.
        // No new paid claim or acceptance receipt is fabricated for the overlap.
        await Effect.runPromise(clock.adjust(2000));
        await recordFailure(harness, first.turnId, false, "2026-01-01T00:00:13.000Z");
        await waitForIntent(harness, 2);
        await Effect.runPromise(clock.adjust(60000));
        await harness.drain();
        const secondThread = await startIndependentThread(harness);
        expect(Effect.runSync(Deferred.isDone(cancelClosed))).toBe(false);
        expect(Effect.runSync(Deferred.isDone(nextPreparation))).toBe(false);
        expect(harness.prepareFailedRootRecovery).toHaveBeenCalledTimes(1);
        expect(await claimCount()).toBe(1);
        expect(
          harness.sendTurn.mock.calls.filter(([request]) => request.threadId === threadId),
        ).toHaveLength(1);
        expect(
          harness.sendTurn.mock.calls.filter(([request]) => request.threadId === secondThread),
        ).toHaveLength(1);
        expect(order).toEqual([]);
        await Effect.runPromise(Deferred.succeed(cancelReleased, undefined));
        await harness.awaitOwnedObserver(Deferred.await(cancelClosed));
        // Reconsideration may now admit its original backed-off wait. Observe that
        // exact next root's wait and drain its admitted worker work before advancing
        // the same fake clock; time spent behind the barrier is not a retry grant.
        await waitFor(async () => {
          const detail = await harness.readThreadDetail(threadId);
          return (
            detail?.activities.some(
              (activity) =>
                activity.turnId === first.turnId &&
                (activity.payload as Record<string, unknown>)?.recovery ===
                  "codex-transient-recovery-waiting",
            ) === true
          );
        });
        await harness.drain();
        await Effect.runPromise(clock.adjust(60000));
        const next = await harness.awaitOwnedObserver(Deferred.await(nextPreparation));
        expect(next.request.expectedFailedRoot).toMatchObject({
          turnId: first.turnId,
          subagentRuntimeId: replacementRuntimeId,
        });
        expect(next.attemptId).not.toBe(
          harness.prepareFailedRootRecovery.mock.calls[0]![0].attemptId,
        );
        expect(harness.prepareFailedRootRecovery).toHaveBeenCalledTimes(2);
        expect(await claimCount()).toBe(2);
        expect(order).toEqual(["cancel-closed", "prepared-next"]);
        expect(
          harness.sendTurn.mock.calls.filter(([request]) => request.threadId === threadId),
        ).toHaveLength(1);
        expect(harness.stopSession).not.toHaveBeenCalled();
      } finally {
        await Effect.runPromise(Deferred.succeed(cancelReleased, undefined));
      }
    });

    it("keeps a legal 31-second private preparation zero-paid until its exact owner is ready", async () => {
      const clock = await makeClock();
      const harness = await createHarness({ startReactor: false, testClock: clock });
      const originalPrepare = harness.prepareFailedRootRecovery.getMockImplementation()!;
      let opening:
        | Parameters<NonNullable<ProviderServiceShape["prepareFailedRootRecovery"]>>[0]
        | undefined;
      let ready = false;
      harness.prepareFailedRootRecovery.mockImplementation((request) =>
        Effect.sync(() => {
          opening = request;
          return {
            threadId: request.request.threadId,
            attemptId: request.attemptId,
            requestCommitment: codexFailedRootPreparationCommitment(
              request.attemptId,
              request.request,
            ),
            preparationSequence: request.preparationSequence,
            state: "preparing" as const,
            phase: "opening" as const,
          };
        }),
      );
      harness.readFailedRootRecovery.mockImplementation(() =>
        Effect.suspend(() => {
          if (!opening) return Effect.die("Read before synthetic opening");
          if (ready) return originalPrepare(opening);
          return Effect.succeed({
            threadId: opening.request.threadId,
            attemptId: opening.attemptId,
            requestCommitment: codexFailedRootPreparationCommitment(
              opening.attemptId,
              opening.request,
            ),
            preparationSequence: opening.preparationSequence,
            state: "preparing" as const,
            phase: "opening" as const,
          });
        }),
      );
      await seed(harness);
      await waitForIntent(harness);
      await Effect.runPromise(clock.adjust(1000));
      await waitFor(() => opening !== undefined);
      await Effect.runPromise(clock.adjust(31000));
      expect(harness.sendTurn).not.toHaveBeenCalled();
      expect(harness.prepareFailedRootRecovery).toHaveBeenCalledTimes(1);
      ready = true;
      await Effect.runPromise(clock.adjust(60000));
      await waitFor(() => harness.sendTurn.mock.calls.length === 1);
      await harness.drain();
      expect(harness.sendTurn).toHaveBeenCalledTimes(1);
      expect(harness.sendTurn.mock.calls[0]![0].preparedFailedRootRecovery).toMatchObject({
        attemptId: opening!.attemptId,
        preparationSequence: 0,
      });
    });

    it.each(["Stop", "new input"] as const)(
      "retires the exact private preparation on %s before any paid send",
      async (control) => {
        const clock = await makeClock();
        const harness = await createHarness({ startReactor: false, testClock: clock });
        let opening:
          | Parameters<NonNullable<ProviderServiceShape["prepareFailedRootRecovery"]>>[0]
          | undefined;
        harness.prepareFailedRootRecovery.mockImplementation((request) =>
          Effect.sync(() => {
            opening = request;
            return {
              threadId: request.request.threadId,
              attemptId: request.attemptId,
              requestCommitment: codexFailedRootPreparationCommitment(
                request.attemptId,
                request.request,
              ),
              preparationSequence: request.preparationSequence,
              state: "preparing" as const,
              phase: "opening" as const,
            };
          }),
        );
        await seed(harness);
        await waitForIntent(harness);
        await Effect.runPromise(clock.adjust(1000));
        await waitFor(() => opening !== undefined);
        if (control === "Stop")
          await Effect.runPromise(
            harness.engine.dispatch({
              type: "thread.session.stop",
              commandId: CommandId.make("phased-stop"),
              threadId,
              createdAt: "2026-01-01T00:00:12.000Z",
            }),
          );
        else
          await Effect.runPromise(
            harness.engine.dispatch({
              type: "thread.turn.start",
              commandId: CommandId.make("phased-new-input"),
              threadId,
              message: {
                messageId: MessageId.make("phased-new-message"),
                role: "user",
                text: "New input",
                attachments: [],
              },
              runtimeMode: "full-access",
              interactionMode: "default",
              createdAt: "2026-01-01T00:00:12.000Z",
            }),
          );
        await Effect.runPromise(clock.adjust(60000));
        await waitFor(() => harness.cancelFailedRootRecovery.mock.calls.length === 1);
        expect(harness.cancelFailedRootRecovery.mock.calls[0]![0]).toEqual({
          threadId,
          attemptId: opening!.attemptId,
          requestCommitment: codexFailedRootPreparationCommitment(
            opening!.attemptId,
            opening!.request,
          ),
        });
        expect(
          harness.sendTurn.mock.calls.filter(
            ([request]) => request.preparedFailedRootRecovery !== undefined,
          ),
        ).toHaveLength(0);
      },
    );

    it("refuses a legacy owner before preparation or paid submission", async () => {
      const clock = await makeClock();
      const harness = await createHarness({
        startReactor: false,
        testClock: clock,
        codexPhasedFailedRootRecovery: false,
      });
      await seed(harness);
      await waitForIntent(harness);
      await Effect.runPromise(clock.adjust(60000));
      await harness.drain();
      expect(harness.prepareFailedRootRecovery).not.toHaveBeenCalled();
      expect(harness.sendTurn).not.toHaveBeenCalled();
      expect(harness.recoveryTransitions).toHaveLength(0);
    });

    it("rejects a mismatched private preparation without a paid call", async () => {
      const clock = await makeClock();
      const harness = await createHarness({ startReactor: false, testClock: clock });
      harness.prepareFailedRootRecovery.mockImplementation((request) =>
        Effect.succeed({
          threadId: request.request.threadId,
          attemptId: request.attemptId,
          requestCommitment: "f".repeat(64),
          preparationSequence: request.preparationSequence,
          state: "preparing",
          phase: "opening",
        }),
      );
      await seed(harness);
      await waitForIntent(harness);
      await Effect.runPromise(clock.adjust(1000));
      await waitFor(() => harness.prepareFailedRootRecovery.mock.calls.length === 1);
      await harness.drain();
      expect(harness.sendTurn).not.toHaveBeenCalled();
      expect(harness.recoveryTransitions).toHaveLength(0);
    });

    it("retires only the private reservation when its prepared owner is no longer current", async () => {
      const clock = await makeClock();
      const harness = await createHarness({ startReactor: false, testClock: clock });
      const originalInventory = harness.listSessions.getMockImplementation()!;
      harness.listSessions.mockImplementation(() =>
        originalInventory().pipe(
          Effect.map((sessions) =>
            harness.prepareFailedRootRecovery.mock.calls.length === 0
              ? sessions
              : sessions.map((session) =>
                  session.threadId !== threadId
                    ? session
                    : {
                        ...session,
                        subagentRuntimeId: SubagentRuntimeId.make(
                          "00000000-0000-4000-8000-000000000299",
                        ),
                      },
                ),
          ),
        ),
      );
      await seed(harness);
      await waitForIntent(harness);
      await Effect.runPromise(clock.adjust(1000));
      await waitFor(() => harness.cancelFailedRootRecovery.mock.calls.length === 1);
      await harness.drain();
      expect(harness.sendTurn).not.toHaveBeenCalled();
      expect(harness.stopSession).not.toHaveBeenCalled();
      const preparation = harness.prepareFailedRootRecovery.mock.calls[0]![0];
      expect(harness.cancelFailedRootRecovery.mock.calls[0]![0]).toEqual({
        threadId,
        attemptId: preparation.attemptId,
        requestCommitment: codexFailedRootPreparationCommitment(
          preparation.attemptId,
          preparation.request,
        ),
      });
      expect(harness.runtimeSessions[0]?.subagentRuntimeId).toBe(
        harness.recoveryTransitions[0]?.replacement.subagentRuntimeId,
      );
      const detail = await harness.readThreadDetail(threadId);
      expect(
        detail?.activities.some(
          (activity) =>
            (activity.payload as Record<string, unknown>)?.recovery ===
              "codex-transient-preparation" &&
            (activity.payload as Record<string, unknown>)?.phase === "uncertain",
        ),
      ).toBe(true);
      await Effect.runPromise(clock.adjust(120000));
      expect(harness.prepareFailedRootRecovery).toHaveBeenCalledTimes(1);
      expect(harness.sendTurn).not.toHaveBeenCalled();
    });

    it("never resends an unknown paid acknowledgement after the preparation permit is consumed", async () => {
      const clock = await makeClock();
      const harness = await createHarness({ startReactor: false, testClock: clock });
      harness.sendTurn.mockImplementation(() => Effect.never);
      await seed(harness);
      await waitForIntent(harness);
      await Effect.runPromise(clock.adjust(1000));
      await waitFor(() => harness.sendTurn.mock.calls.length === 1);
      await Effect.runPromise(clock.adjust(31000));
      await harness.drain();
      await Effect.runPromise(clock.adjust(120000));
      expect(harness.sendTurn).toHaveBeenCalledTimes(1);
      expect(harness.prepareFailedRootRecovery).toHaveBeenCalledTimes(1);
    });

    it("retries definite zero-paid preparation with one immutable claim and distinct sequences", async () => {
      const clock = await makeClock();
      const harness = await createHarness({ startReactor: false, testClock: clock });
      const originalPrepare = harness.prepareFailedRootRecovery.getMockImplementation()!;
      const token = "b".repeat(64);
      harness.prepareFailedRootRecovery.mockImplementation((request) => {
        if (request.preparationSequence === 0)
          return Effect.succeed({
            threadId: request.request.threadId,
            attemptId: request.attemptId,
            requestCommitment: codexFailedRootPreparationCommitment(
              request.attemptId,
              request.request,
            ),
            preparationSequence: 0,
            state: "retryable",
            phase: "retired",
            category: "transport",
            reason: "pre-retirement-refusal",
            continuationToken: token,
          });
        expect(request.preparationSequence).toBe(1);
        expect(request.continuationToken).toBe(token);
        return originalPrepare(request);
      });
      await seed(harness);
      await waitForIntent(harness);
      await Effect.runPromise(clock.adjust(1000));
      await waitFor(() => harness.prepareFailedRootRecovery.mock.calls.length === 1);
      expect(harness.sendTurn).not.toHaveBeenCalled();
      expect(harness.recoveryTransitions).toHaveLength(0);
      await Effect.runPromise(clock.adjust(60000));
      await waitFor(() => harness.sendTurn.mock.calls.length === 1);
      await harness.drain();
      expect(harness.prepareFailedRootRecovery).toHaveBeenCalledTimes(2);
      const [first, second] = harness.prepareFailedRootRecovery.mock.calls.map(
        ([request]) => request,
      );
      expect(second!.attemptId).toBe(first!.attemptId);
      expect(second!.request).toEqual(first!.request);
      expect(harness.sendTurn.mock.calls[0]![0].preparedFailedRootRecovery).toMatchObject({
        attemptId: first!.attemptId,
        preparationSequence: 1,
      });
      const rows = await Effect.runPromise(
        harness.sql<{
          readonly kind: string;
        }>`SELECT json_extract(payload_json, '$.activity.payload.recovery') AS kind FROM orchestration_events WHERE stream_id = ${threadId} AND json_extract(payload_json, '$.activity.payload.recovery') IN ('codex-transient-continuation-attempted', 'codex-transient-continuation-resubmit-attempted', 'codex-transient-continuation-unsubmitted')`,
      );
      expect(rows.map((row) => row.kind)).toEqual(["codex-transient-continuation-attempted"]);
      expect(await failedCompletedAt(harness)).toBe("2026-01-01T00:00:04.000Z");
    });

    it("never treats a paid error's old refusal text as zero-paid retry authority", async () => {
      const clock = await makeClock();
      const harness = await createHarness({ startReactor: false, testClock: clock });
      harness.sendTurn.mockImplementation(() =>
        Effect.fail(
          new ProviderAdapterRequestError({
            provider: "codex",
            method: "turn/start",
            detail: "Synthetic refusal after paid admission",
            failedRootRetirementRefusal: "notifications-pending",
          }),
        ),
      );
      await seed(harness);
      await waitForIntent(harness);
      await Effect.runPromise(clock.adjust(1000));
      await waitFor(() => harness.sendTurn.mock.calls.length === 1);
      await harness.drain();
      await Effect.runPromise(clock.adjust(120000));
      expect(harness.sendTurn).toHaveBeenCalledTimes(1);
      expect(harness.prepareFailedRootRecovery).toHaveBeenCalledTimes(1);
      const receipts = await Effect.runPromise(
        harness.sql<{
          readonly count: number;
        }>`SELECT COUNT(*) AS count FROM orchestration_events WHERE stream_id = ${threadId} AND json_extract(payload_json, '$.activity.payload.recovery') IN ('codex-transient-continuation-unsubmitted', 'codex-transient-continuation-resubmit-attempted')`,
      );
      expect(receipts).toEqual([{ count: 0 }]);
      expect(await failedCompletedAt(harness)).toBe("2026-01-01T00:00:04.000Z");
    });

    it("waits then requests cold same-history recovery without a separate start, steer, prompt replay or private public metadata", async () => {
      const clock = await makeClock();
      const harness = await createHarness({ startReactor: false, testClock: clock });
      const accepted = Effect.runSync(
        Deferred.make<{ readonly threadId: ThreadId; readonly turnId: TurnId }>(),
      );
      const originalSend = harness.sendTurn.getMockImplementation()!;
      harness.sendTurn.mockImplementationOnce((request) =>
        originalSend(request).pipe(Effect.tap((result) => Deferred.succeed(accepted, result))),
      );
      await seed(harness);
      await waitForIntent(harness);
      expect(harness.sendTurn).not.toHaveBeenCalled();
      const waiting = (await harness.readModel()).threads.find((thread) => thread.id === threadId);
      expect(waiting?.session).toMatchObject({
        status: "ready",
        activeTurnId: null,
        updatedAt: "2026-01-01T00:00:04.000Z",
        subagentRuntimeId: runtimeId,
        lastError: "Temporary provider failure",
      });
      expect(waiting?.latestTurn).toMatchObject({ turnId: failedRoot, state: "error" });
      const terminalTime = waiting?.latestTurn?.completedAt;
      expect(terminalTime).toBe("2026-01-01T00:00:04.000Z");
      await Effect.runPromise(clock.adjust(1000));
      const acknowledgement = await Effect.runPromise(Deferred.await(accepted));
      expect(acknowledgement.threadId).toBe(threadId);
      expect(acknowledgement.turnId).not.toBe(failedRoot);
      await waitForAcceptedReplacement(harness, acknowledgement.turnId, runtimeId);
      await harness.drain();
      expect(harness.sendTurn).toHaveBeenCalledTimes(1);
      expect(harness.startSession).not.toHaveBeenCalled();
      expect(harness.stopSession).not.toHaveBeenCalled();
      expect(harness.steerTurn).not.toHaveBeenCalled();
      expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
        threadId,
        allowActiveTurnSteerFallback: false,
        expectedFailedRoot: {
          turnId: failedRoot,
          subagentRuntimeId: runtimeId,
          providerThreadId: "private-native-root",
          observedAt: "2026-01-01T00:00:04.000Z",
          providerInstanceId: instanceId,
          restartSession: true,
        },
      });
      const request = harness.sendTurn.mock.calls[0]?.[0];
      expect(request?.input).not.toContain(originalText);
      expect(request).not.toHaveProperty("attachments");
      expect(request).not.toHaveProperty("modelSelection");
      const replacement = harness.runtimeSessions[0]!;
      expect(replacement.subagentRuntimeId).not.toBe(runtimeId);
      expect(replacement.resumeCursor).toEqual({ opaque: "existing-native-context" });
      expect(replacement.runtimeMode).toBe("full-access");
      const detail = await harness.readThreadDetail(threadId);
      expect(encodeJsonString(detail?.activities)).not.toContain("private-native-root");
      expect(
        detail?.activities.some(
          (activity) =>
            (activity.payload as Record<string, unknown>)?.recovery ===
            "codex-transient-continuation-accepted",
        ),
      ).toBe(true);
      const acceptedEvents = await Effect.runPromise(
        harness.engine.readEvents(0).pipe(Stream.runCollect),
      );
      const acceptance = acceptedEvents.find(
        (event) =>
          event.type === "thread.activity-appended" &&
          (event.payload.activity.payload as Record<string, unknown>)?.recovery ===
            "codex-transient-continuation-accepted",
      );
      expect(
        acceptance?.type === "thread.activity-appended"
          ? acceptance.payload.activity.payload
          : undefined,
      ).toMatchObject({
        previousSubagentRuntimeId: runtimeId,
        subagentRuntimeId: replacement.subagentRuntimeId,
        nativeConversationCommitment: codexRecoveryConversationCommitment({
          threadId,
          providerInstanceId: instanceId,
          providerThreadId: "private-native-root",
        }),
      });
      // Operational waiting/attempt/ACK notices are not extra execution by
      // the failed root. Its recorded duration remains immutable.
      expect(await failedCompletedAt(harness)).toBe(terminalTime);
    });

    it("preserves the exponential chain across a definitely accepted then failed continuation", async () => {
      const clock = await makeClock();
      const harness = await createHarness({ startReactor: false, testClock: clock });
      const accepted = Effect.runSync(
        Deferred.make<{ readonly threadId: ThreadId; readonly turnId: TurnId }>(),
      );
      const originalSend = harness.sendTurn.getMockImplementation()!;
      harness.sendTurn.mockImplementationOnce((request) =>
        originalSend(request).pipe(Effect.tap((result) => Deferred.succeed(accepted, result))),
      );
      await seed(harness);
      await waitForIntent(harness);
      await Effect.runPromise(clock.adjust(1000));
      const acknowledgement = await Effect.runPromise(Deferred.await(accepted));
      expect(acknowledgement).toEqual({ threadId, turnId: TurnId.make("turn-1") });
      const replacementRuntimeId = await waitForAcceptedReplacement(
        harness,
        acknowledgement.turnId,
        runtimeId,
      );
      await harness.drain();
      expect(harness.sendTurn).toHaveBeenCalledTimes(1);
      const nextRoot = TurnId.make("turn-1");
      // This failure follows actual accepted work. Native fixture chronology
      // must not put it at 05Z before the 11Z ACK and then demand that the
      // monotone durable session clock regress to its old synthetic timestamp.
      await recordFailure(
        harness,
        nextRoot,
        false,
        DateTime.formatIso(DateTime.makeUnsafe(await Effect.runPromise(clock.currentTimeMillis))),
      );
      await waitForIntent(harness, 2);
      await Effect.runPromise(clock.adjust(1000));
      await harness.drain();
      expect(harness.sendTurn).toHaveBeenCalledTimes(1);
      const secondAccepted = Effect.runSync(
        Deferred.make<{ readonly threadId: ThreadId; readonly turnId: TurnId }>(),
      );
      harness.sendTurn.mockImplementationOnce((request) =>
        originalSend(request).pipe(
          Effect.map((result) => ({ ...result, turnId: TurnId.make("turn-2") })),
          Effect.tap((result) => Deferred.succeed(secondAccepted, result)),
        ),
      );
      await Effect.runPromise(clock.adjust(1000));
      const secondAcknowledgement = await Effect.runPromise(Deferred.await(secondAccepted));
      expect(secondAcknowledgement).toEqual({ threadId, turnId: TurnId.make("turn-2") });
      await waitForAcceptedReplacement(harness, secondAcknowledgement.turnId, replacementRuntimeId);
      await harness.drain();
      expect(harness.sendTurn).toHaveBeenCalledTimes(2);
      expect(harness.sendTurn.mock.calls[1]?.[0].expectedFailedRoot?.turnId).toBe(nextRoot);
      const rows = await Effect.runPromise(harness.sql<{ readonly attempt: number }>`
        SELECT json_extract(event.payload_json, '$.runtimeRecovery.codexTransientFailure.retryAttempt') AS attempt
        FROM orchestration_codex_transient_recovery_intents AS intent
        JOIN orchestration_events AS event ON event.sequence = intent.sequence
        WHERE intent.source_kind = 'intent' ORDER BY intent.sequence`);
      expect(rows.map((row) => row.attempt)).toEqual([0, 1]);
      expect(harness.startSession).not.toHaveBeenCalled();
    });

    it("continues past the saturated attempt counter until explicit Stop without replaying work", async () => {
      const clock = await makeClock();
      const harness = await createHarness({ startReactor: false, testClock: clock });
      const acceptSyntheticRoot = () =>
        Effect.sync(() => {
          const turnId = TurnId.make(`continued-root-${harness.sendTurn.mock.calls.length}`);
          // Match the live native owner at ACK, allowing ordinary accepted-start
          // reconciliation to consume the exact pending continuation input.
          const prior = harness.runtimeSessions[0]!;
          const { codexRootTurnFailure: _failure, ...owner } = prior;
          harness.runtimeSessions.splice(0, 1, {
            ...owner,
            status: "running",
            activeTurnId: turnId,
          });
          return { threadId, turnId };
        });
      await seed(harness);
      const terminalTime = await failedCompletedAt(harness);
      let clockNow = Date.parse("2026-01-01T00:00:10.000Z");
      // Exercise the real SQL-backed worker rather than only its delay helper.
      // Thirty is a bounded persisted exponent, not a retry-count ceiling. Every
      // newly accepted native root supplies its own definite failure proof.
      for (let attempt = 0; attempt < 36; attempt += 1) {
        const accepted = Effect.runSync(Deferred.make<ProviderTurnStartResult>());
        const previousRuntimeId = harness.runtimeSessions[0]!.subagentRuntimeId!;
        harness.sendTurn.mockImplementationOnce(() =>
          acceptSyntheticRoot().pipe(Effect.tap((result) => Deferred.succeed(accepted, result))),
        );
        try {
          await waitForIntent(harness, attempt + 1);
        } catch (cause) {
          throw new Error(`Missing persistent recovery intent ${attempt + 1}`, { cause });
        }
        const elapsed = attempt === 0 ? 1000 : 60_000;
        await Effect.runPromise(clock.adjust(elapsed));
        clockNow += elapsed;
        const acknowledgement = await Effect.runPromise(Deferred.await(accepted));
        // A mock invocation/drain is not the committed ACK projection. The next
        // synthetic failure must belong to the exact accepted running owner.
        await waitForAcceptedReplacement(harness, acknowledgement.turnId, previousRuntimeId);
        await harness.drain();
        const request = harness.sendTurn.mock.calls[attempt]?.[0];
        expect(request?.expectedFailedRoot?.turnId).toBe(
          attempt === 0 ? failedRoot : TurnId.make(`continued-root-${attempt}`),
        );
        expect(request?.input).not.toContain(originalText);
        expect(request).not.toHaveProperty("attachments");
        await Effect.runPromise(clock.adjust(1));
        clockNow += 1;
        await recordFailure(
          harness,
          TurnId.make(`continued-root-${attempt + 1}`),
          false,
          DateTime.formatIso(DateTime.makeUnsafe(clockNow)),
        );
      }
      await waitForIntent(harness, 37);
      const rows = await Effect.runPromise(harness.sql<{ readonly attempt: number }>`
        SELECT json_extract(event.payload_json, '$.runtimeRecovery.codexTransientFailure.retryAttempt') AS attempt
        FROM orchestration_codex_transient_recovery_intents AS intent
        JOIN orchestration_events AS event ON event.sequence = intent.sequence
        WHERE intent.source_kind = 'intent' ORDER BY intent.sequence`);
      expect(rows.map((row) => row.attempt)).toEqual(
        Array.from({ length: 37 }, (_, attempt) => Math.min(attempt, 30)),
      );
      const ordinalRows = await Effect.runPromise(harness.sql<{ readonly ordinal: number }>`
        SELECT json_extract(event.payload_json, '$.runtimeRecovery.codexTransientFailure.continuationOrdinal') AS ordinal
        FROM orchestration_codex_transient_recovery_intents AS intent
        JOIN orchestration_events AS event ON event.sequence = intent.sequence
        WHERE intent.source_kind = 'intent' ORDER BY intent.sequence`);
      expect(ordinalRows.map((row) => row.ordinal)).toEqual(
        Array.from({ length: 37 }, (_, index) => index + 1),
      );
      // The operational deadline is the actual bounded sleep, not the native
      // provider's internal retry fraction or a prediction from its warning.
      const waits = await Effect.runPromise(harness.sql<{
        readonly ordinal: number;
        readonly delay: number;
      }>`
        SELECT json_extract(payload_json, '$.activity.payload.continuationOrdinal') AS ordinal,
          CAST(ROUND((julianday(json_extract(payload_json, '$.activity.payload.retryAt')) -
            julianday(json_extract(payload_json, '$.activity.createdAt'))) * 86400000) AS INTEGER) AS delay
        FROM orchestration_events WHERE event_type = 'thread.activity-appended'
          AND json_extract(payload_json, '$.activity.payload.recovery') = 'codex-transient-recovery-waiting'
        ORDER BY sequence`);
      expect(waits.map((row) => row.ordinal)).toEqual(
        Array.from({ length: 37 }, (_, index) => index + 1),
      );
      waits.forEach((row, index) => {
        const base = Math.min(60000, 1000 * 2 ** Math.min(index, 6));
        expect(row.delay).toBeGreaterThanOrEqual(base * 0.75);
        expect(row.delay).toBeLessThanOrEqual(base);
      });
      expect(await failedCompletedAt(harness)).toBe(terminalTime);
      expect(harness.startSession).not.toHaveBeenCalled();
      expect(harness.stopSession).not.toHaveBeenCalled();
      expect(harness.steerTurn).not.toHaveBeenCalled();
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.stop",
          commandId: CommandId.make("cmd-stop-saturated-recovery"),
          threadId,
          createdAt: "2026-01-01T01:00:00.000Z",
        }),
      );
      await waitFor(() => harness.stopSession.mock.calls.length === 1);
      await harness.drain();
      await Effect.runPromise(clock.adjust(120_000));
      await harness.drain();
      expect(harness.sendTurn).toHaveBeenCalledTimes(36);
    });

    it.each(["failure", "intent"] as const)(
      "recovers indexed %s authority after more than256 child updates",
      async (kind) => {
        const clock = await makeClock();
        const harness = await createHarness({ startReactor: false, testClock: clock });
        const marker = await seed(harness, false);
        if (kind === "intent")
          await Effect.runPromise(
            harness.engine.dispatch({
              type: "thread.turn.start",
              commandId: CommandId.make("server:seeded-transient-intent"),
              threadId,
              message: {
                messageId: MessageId.make("seeded-transient-intent"),
                role: "user",
                text: "Continue existing native work without replaying prior actions.",
                attachments: [],
              },
              modelSelection: { instanceId, model: "gpt-5-codex" },
              runtimeMode: "full-access",
              interactionMode: "default",
              runtimeRecovery: {
                sourceEventSequence: marker.sequence,
                turnId: failedRoot,
                sessionUpdatedAt: "2026-01-01T00:00:04.000Z",
                codexTransientFailure: {
                  providerInstanceId: instanceId,
                  subagentRuntimeId: runtimeId,
                  chainSourceEventSequence: marker.sequence,
                  retryAttempt: 0,
                },
              },
              createdAt: "2026-01-01T00:00:05.000Z",
            }),
          );
        for (let i = 0; i < 300; i += 1)
          await Effect.runPromise(
            harness.engine.dispatch({
              type: "thread.activity.append",
              commandId: CommandId.make(`server:child-noise-${i}`),
              threadId,
              activity: {
                id: EventId.make(`child-noise-${i}`),
                kind: "runtime.warning",
                tone: "info",
                summary: "Synthetic child progress",
                turnId: failedRoot,
                payload: { childProgress: i },
                createdAt: "2026-01-01T00:00:06.000Z",
              },
              createdAt: "2026-01-01T00:00:06.000Z",
            }),
          );
        const starting = harness.startReactor();
        await waitForIntent(harness);
        await waitFor(
          async () =>
            (await harness.readThreadDetail(threadId))?.activities.some(
              (activity) =>
                (activity.payload as Record<string, unknown>)?.recovery ===
                "codex-transient-recovery-waiting",
            ) === true,
        );
        await Effect.runPromise(clock.adjust(1));
        await starting;
        expect(harness.sendTurn).not.toHaveBeenCalled();
        await Effect.runPromise(clock.adjust(1000));
        await waitFor(() => harness.sendTurn.mock.calls.length === 1);
        await harness.drain();
        expect(harness.startSession).not.toHaveBeenCalled();
        expect(harness.sendTurn.mock.calls[0]?.[0].expectedFailedRoot?.subagentRuntimeId).toBe(
          runtimeId,
        );
      },
    );

    it.each([false, true])(
      "preserves terminal-before-ACK timestamp and receipt with Stop=%s",
      async (stop) => {
        const clock = await makeClock();
        const harness = await createHarness({ startReactor: false, testClock: clock });
        const reached = Effect.runSync(Deferred.make<void>());
        const release = Effect.runSync(Deferred.make<void>());
        const nextRoot = TurnId.make("failed-before-ack");
        harness.sendTurn.mockImplementationOnce(() =>
          Effect.gen(function* () {
            // The native owner can report failure before its acceptance reply.
            // This queues a marker behind the currently executing serial send.
            yield* Effect.promise(() => recordFailure(harness, nextRoot));
            yield* Deferred.succeed(reached, undefined);
            yield* Deferred.await(release);
            return { threadId, turnId: nextRoot };
          }),
        );
        await seed(harness);
        await waitForIntent(harness);
        await Effect.runPromise(clock.adjust(1000));
        await Effect.runPromise(Deferred.await(reached));
        const terminal = await harness.readThreadDetail(threadId);
        expect(terminal?.latestTurn).toMatchObject({ turnId: nextRoot, state: "error" });
        expect(terminal?.session?.updatedAt).toBe("2026-01-01T00:00:05.000Z");
        if (stop)
          await Effect.runPromise(
            harness.engine.dispatch({
              type: "thread.session.stop",
              commandId: CommandId.make("cmd-stop-before-transient-ack"),
              threadId,
              createdAt: "2026-01-01T00:00:06.000Z",
            }),
          );
        await Effect.runPromise(Deferred.succeed(release, undefined));
        await harness.drain();
        const settled = await harness.readThreadDetail(threadId);
        expect(settled?.latestTurn).toMatchObject({ turnId: nextRoot, state: "error" });
        if (!stop) {
          await waitForIntent(harness, 2);
          expect(settled?.session).toMatchObject({
            status: "ready",
            updatedAt: "2026-01-01T00:00:05.000Z",
          });
          const rows = await Effect.runPromise(harness.sql<{ readonly attempt: number }>`
          SELECT json_extract(event.payload_json, '$.runtimeRecovery.codexTransientFailure.retryAttempt') AS attempt
          FROM orchestration_codex_transient_recovery_intents AS intent
          JOIN orchestration_events AS event ON event.sequence = intent.sequence
          WHERE source_kind = 'intent' ORDER BY intent.sequence`);
          expect(rows.map((row) => row.attempt)).toEqual([0, 1]);
        } else {
          await Effect.runPromise(clock.adjust(60000));
          await harness.drain();
          const rows = await Effect.runPromise(harness.sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM orchestration_codex_transient_recovery_intents WHERE source_kind = 'intent'`);
          expect(rows[0]?.count).toBe(1);
        }
        expect(harness.sendTurn).toHaveBeenCalledTimes(1);
        expect(harness.startSession).not.toHaveBeenCalled();
      },
    );

    it.each([
      "transient",
      "permanent",
      "foreign context",
      "unknown inventory",
      "native null policy",
      "native omitted policy",
      "native numeric policy",
    ] as const)(
      "associates a no-start failed ACK only from exact fresh proof: %s",
      async (scenario) => {
        const clock = await makeClock();
        const harness = await createHarness({ startReactor: false, testClock: clock });
        const accepted = Effect.runSync(
          Deferred.make<{ readonly threadId: ThreadId; readonly turnId: TurnId }>(),
        );
        const nextRoot = TurnId.make("failed-without-start");
        const completedAt = "2026-01-01T00:00:11.000Z";
        const originalInventory = harness.listSessions.getMockImplementation()!;
        harness.sendTurn.mockImplementationOnce(() =>
          Effect.sync(() => {
            const live = harness.runtimeSessions[0]!;
            harness.runtimeSessions[0] = {
              ...live,
              status: "ready",
              activeTurnId: undefined,
              lastError: "Fresh B failure",
              updatedAt: completedAt,
              codexRootTurnFailure: {
                turnId: nextRoot,
                providerThreadId:
                  scenario === "foreign context" ? "foreign-native-context" : "private-native-root",
                observedAt: completedAt,
                ...(scenario === "permanent" ? {} : { category: "transport" as const }),
              },
            };
            if (scenario.startsWith("native ")) {
              const {
                codexContextWindowOverride: _oldContext,
                codexAutoCompactTokenLimit: _oldCompaction,
                maxConcurrentSubagents: _oldLimit,
                ...freshOwner
              } = harness.runtimeSessions[0]!;
              harness.runtimeSessions[0] = {
                ...freshOwner,
                ...(scenario === "native omitted policy"
                  ? {}
                  : scenario === "native null policy"
                    ? {
                        codexContextWindowOverride: null,
                        codexAutoCompactTokenLimit: null,
                        maxConcurrentSubagents: null,
                      }
                    : {
                        codexContextWindowOverride: 800_000,
                        codexAutoCompactTokenLimit: 640_000,
                        maxConcurrentSubagents: 3,
                      }),
              };
            }
            if (scenario === "unknown inventory")
              harness.listSessions.mockImplementation(() =>
                Effect.die("synthetic unknown inventory"),
              );
            return { threadId, turnId: nextRoot };
          }).pipe(Effect.tap((result) => Deferred.succeed(accepted, result))),
        );
        await seed(
          harness,
          true,
          scenario.startsWith("native ")
            ? {
                codexContextWindowOverride: 800_000,
                codexAutoCompactTokenLimit: 720_000,
                maxConcurrentSubagents: 8,
              }
            : undefined,
        );
        await waitForIntent(harness);
        await Effect.runPromise(clock.adjust(1000));
        expect(await Effect.runPromise(Deferred.await(accepted))).toEqual({
          threadId,
          turnId: nextRoot,
        });
        await harness.drain();
        const positive =
          scenario === "transient" || scenario === "permanent" || scenario.startsWith("native ");
        await waitFor(async () => {
          const detail = await harness.readThreadDetail(threadId);
          return positive
            ? detail?.latestTurn?.turnId === nextRoot && detail.latestTurn.state === "error"
            : detail?.activities.some(
                (activity) =>
                  (activity.payload as Record<string, unknown>)?.recovery ===
                  "codex-transient-recovery-uncertain",
              ) === true;
        });
        expect(harness.sendTurn).toHaveBeenCalledTimes(1);
        const rows = await Effect.runPromise(harness.sql<{
          state: string;
          startedAt: string | null;
          completedAt: string | null;
          requestedAt: string | null;
          pendingMessageId: string | null;
        }>`
          SELECT state, started_at AS "startedAt", completed_at AS "completedAt", requested_at AS "requestedAt",
            pending_message_id AS "pendingMessageId" FROM projection_turns
          WHERE thread_id = ${threadId} AND turn_id = ${nextRoot}`);
        const detail = await harness.readThreadDetail(threadId);
        if (
          scenario === "transient" ||
          scenario === "permanent" ||
          scenario.startsWith("native ")
        ) {
          expect(rows).toMatchObject([
            {
              state: "error",
              startedAt: null,
              completedAt,
              requestedAt: "2026-01-01T00:00:10.000Z",
            },
          ]);
          expect(rows[0]?.pendingMessageId).toMatch(/^runtime-recovery:/);
          expect(detail?.latestTurn).toMatchObject({
            turnId: nextRoot,
            state: "error",
            startedAt: null,
            completedAt,
          });
          expect(detail?.session).toMatchObject({
            status: "ready",
            activeTurnId: null,
            updatedAt: completedAt,
          });
          expect(await failedCompletedAt(harness)).toBe("2026-01-01T00:00:04.000Z");
          if (scenario.startsWith("native ")) {
            if (scenario === "native omitted policy") {
              expect(detail?.session).not.toHaveProperty("codexContextWindowOverride");
              expect(detail?.session).not.toHaveProperty("codexAutoCompactTokenLimit");
              expect(detail?.session).not.toHaveProperty("maxConcurrentSubagents");
            } else
              expect(detail?.session).toMatchObject(
                scenario === "native null policy"
                  ? {
                      codexContextWindowOverride: null,
                      codexAutoCompactTokenLimit: null,
                      maxConcurrentSubagents: null,
                    }
                  : {
                      codexContextWindowOverride: 800_000,
                      codexAutoCompactTokenLimit: 640_000,
                      maxConcurrentSubagents: 3,
                    },
              );
          }
          if (scenario === "transient") {
            await waitForIntent(harness, 2);
            const attempts = await Effect.runPromise(harness.sql<{ attempt: number }>`
              SELECT json_extract(event.payload_json, '$.runtimeRecovery.codexTransientFailure.retryAttempt') AS attempt
              FROM orchestration_codex_transient_recovery_intents AS intent
              JOIN orchestration_events AS event ON event.sequence = intent.sequence
              WHERE source_kind = 'intent' ORDER BY intent.sequence`);
            expect(attempts.map((row) => row.attempt)).toEqual([0, 1]);
          } else if (scenario === "permanent") {
            await Effect.runPromise(clock.adjust(60000));
            await harness.drain();
            expect(harness.sendTurn).toHaveBeenCalledTimes(1);
          }
        } else {
          expect(rows).toEqual([]);
          expect(detail?.latestTurn?.turnId).toBe(failedRoot);
          expect(
            detail?.activities.some(
              (activity) =>
                (activity.payload as Record<string, unknown>)?.recovery ===
                "codex-transient-recovery-uncertain",
            ),
          ).toBe(true);
          harness.listSessions.mockImplementation(originalInventory);
          await Effect.runPromise(clock.adjust(60000));
          await harness.drain();
          expect(harness.sendTurn).toHaveBeenCalledTimes(1);
        }
        const events = await Effect.runPromise(
          harness.engine.readEvents(0).pipe(Stream.runCollect),
        );
        expect(
          events.some(
            (event) =>
              event.type === "thread.session-set" &&
              event.payload.session.activeTurnId === nextRoot &&
              event.payload.session.status === "running",
          ),
        ).toBe(false);
        expect(harness.startSession).not.toHaveBeenCalled();
      },
    );

    it.each(["Stop", "newer input", "context edit"] as const)(
      "does not publish a delayed running recovery ACK after %s wins engine admission",
      async (control) => {
        const clock = await makeClock();
        const reached = Effect.runSync(Deferred.make<void>());
        const release = Effect.runSync(Deferred.make<void>());
        const harness = await createHarness({
          startReactor: false,
          testClock: clock,
          beforeCodexRecoveryAcceptedDispatch: Deferred.succeed(reached, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
          ),
        });
        const delayedRoot = TurnId.make("running-ack-held-before-engine-admission");
        const newerMessage = {
          messageId: MessageId.make("input-before-running-ack"),
          role: "user" as const,
          text: "Use this explicit input instead.",
          attachments: [],
        };
        let newerIntentSequence: number | undefined;
        harness.sendTurn.mockImplementationOnce(() =>
          Effect.succeed({ threadId, turnId: delayedRoot }),
        );
        await seed(harness);
        await waitForIntent(harness);
        await Effect.runPromise(clock.adjust(1000));
        await Effect.runPromise(Deferred.await(reached));
        try {
          expect(harness.sendTurn).toHaveBeenCalledTimes(1);
          const receipts = await Effect.runPromise(harness.sql<{ count: number }>`
            SELECT COUNT(*) AS count FROM orchestration_events WHERE stream_id = ${threadId}
              AND event_type = 'thread.activity-appended'
              AND json_extract(payload_json, '$.activity.payload.recovery') = 'codex-transient-continuation-accepted'`);
          expect(receipts[0]?.count).toBe(1);
          if (control === "Stop")
            await Effect.runPromise(
              harness.engine.dispatch({
                type: "thread.session.stop",
                commandId: CommandId.make("cmd-stop-before-running-ack"),
                threadId,
                createdAt: "2026-01-01T00:00:12.000Z",
              }),
            );
          else if (control === "context edit")
            await Effect.runPromise(
              harness.engine.dispatch({
                type: "thread.meta.update",
                commandId: CommandId.make("cmd-context-before-running-ack"),
                threadId,
                codexContextWindowOverride: 600_000,
              }),
            );
          else {
            newerIntentSequence = (
              await Effect.runPromise(
                harness.engine.dispatch({
                  type: "thread.turn.start",
                  commandId: CommandId.make("cmd-input-before-running-ack"),
                  threadId,
                  message: newerMessage,
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  createdAt: "2026-01-01T00:00:12.000Z",
                }),
              )
            ).sequence;
          }
        } finally {
          await Effect.runPromise(Deferred.succeed(release, undefined));
        }
        await harness.drain();
        if (control === "Stop") {
          await waitFor(() => harness.stopSession.mock.calls.length === 1);
          await harness.drain();
          expect(harness.sendTurn).toHaveBeenCalledTimes(1);
        } else if (control === "newer input") {
          // The native replacement already accepted its root even though the
          // durable running ACK is held. This harness deliberately has no live
          // steer capability, so newer input must first remain saved and queued
          // rather than create a second paid root behind the idle projection.
          await waitFor(
            async () =>
              (await harness.readThreadDetail(threadId))?.activities.some(
                (activity) =>
                  activity.kind === "provider.turn.steer.failed" &&
                  activity.turnId === delayedRoot &&
                  (activity.payload as Record<string, unknown>)?.messageId ===
                    newerMessage.messageId &&
                  (activity.payload as Record<string, unknown>)?.intentSequence ===
                    newerIntentSequence &&
                  (activity.payload as Record<string, unknown>)?.retryableFollowUp === true &&
                  (activity.payload as Record<string, unknown>)?.retryAfter === "active-turn",
              ) === true,
          );
          expect(harness.sendTurn).toHaveBeenCalledTimes(1);
          expect(harness.steerTurn).not.toHaveBeenCalled();
          const queued = await harness.readThreadDetail(threadId);
          expect(
            queued?.messages.filter((message) => message.id === newerMessage.messageId),
          ).toMatchObject([
            { id: newerMessage.messageId, role: "user", text: newerMessage.text, attachments: [] },
          ]);
          const nativeIndex = harness.runtimeSessions.findIndex(
            (session) => session.threadId === threadId,
          );
          const ownedRoot = harness.runtimeSessions[nativeIndex]!;
          expect(ownedRoot).toMatchObject({ status: "running", activeTurnId: delayedRoot });
          expect(ownedRoot.subagentRuntimeId).not.toBe(runtimeId);
          expect(ownedRoot.resumeCursor).toEqual({ opaque: "existing-native-context" });
          await Effect.runPromise(clock.adjust(2000));
          const completedAt = DateTime.formatIso(
            DateTime.makeUnsafe(await Effect.runPromise(clock.currentTimeMillis)),
          );
          // Complete only this fixture-owned accepted root. Native completion
          // truth does not publish the cancelled running ACK or fabricate a
          // durable start for it; the later explicit canonical-message retry
          // follows the existing normal input admission path.
          await Effect.runPromise(
            Effect.sync(() => {
              expect(harness.runtimeSessions[nativeIndex]).toBe(ownedRoot);
              const {
                activeTurnId: _active,
                codexRootTurnFailure: _failure,
                ...idleOwner
              } = ownedRoot;
              harness.runtimeSessions[nativeIndex] = {
                ...idleOwner,
                status: "ready",
                updatedAt: completedAt,
                codexRootTurnCompletion: {
                  turnId: delayedRoot,
                  providerThreadId: "private-native-root",
                  observedAt: completedAt,
                },
              };
            }),
          );
          expect(harness.runtimeSessions[nativeIndex]).toMatchObject({
            subagentRuntimeId: ownedRoot.subagentRuntimeId,
            status: "ready",
            codexRootTurnCompletion: { turnId: delayedRoot, observedAt: completedAt },
          });
          expect(harness.runtimeSessions[nativeIndex]).not.toHaveProperty("activeTurnId");
          const accepted = Effect.runSync(
            Deferred.make<{ readonly threadId: ThreadId; readonly turnId: TurnId }>(),
          );
          const originalSend = harness.sendTurn.getMockImplementation()!;
          harness.sendTurn.mockImplementationOnce((request) =>
            originalSend(request).pipe(Effect.tap((result) => Deferred.succeed(accepted, result))),
          );
          await Effect.runPromise(
            harness.engine.dispatch({
              type: "thread.turn.start",
              commandId: CommandId.make("cmd-retry-input-after-owned-root-completion"),
              threadId,
              message: newerMessage,
              runtimeMode: "full-access",
              interactionMode: "default",
              createdAt: completedAt,
            }),
          );
          const acknowledgement = await Effect.runPromise(Deferred.await(accepted));
          expect(acknowledgement.threadId).toBe(threadId);
          expect(acknowledgement.turnId).not.toBe(delayedRoot);
          await waitFor(async () => {
            const detail = await harness.readThreadDetail(threadId);
            return (
              detail?.latestTurn?.turnId === acknowledgement.turnId &&
              detail.latestTurn.state === "running" &&
              detail.session?.activeTurnId === acknowledgement.turnId
            );
          });
          await harness.drain();
          expect(harness.sendTurn).toHaveBeenCalledTimes(2);
          expect(harness.sendTurn.mock.calls[1]?.[0]).toMatchObject({
            input: newerMessage.text,
            messageId: newerMessage.messageId,
          });
          expect(harness.sendTurn.mock.calls[1]?.[0]).not.toHaveProperty("expectedFailedRoot");
        } else expect(harness.sendTurn).toHaveBeenCalledTimes(1);
        const events = await Effect.runPromise(
          harness.engine.readEvents(0).pipe(Stream.runCollect),
        );
        expect(
          events.filter(
            (event) =>
              event.type === "thread.session-set" &&
              event.payload.session.activeTurnId === delayedRoot &&
              event.payload.session.status === "running",
          ),
        ).toEqual([]);
        expect((await harness.readThreadDetail(threadId))?.latestTurn?.turnId).not.toBe(
          delayedRoot,
        );
        expect(await failedCompletedAt(harness)).toBe("2026-01-01T00:00:04.000Z");
      },
    );

    it.each(["Stop", "newer input"] as const)(
      "does not associate no-start B after %s wins the final CAS",
      async (control) => {
        const clock = await makeClock();
        const reached = Effect.runSync(Deferred.make<void>());
        const release = Effect.runSync(Deferred.make<void>());
        const harness = await createHarness({
          startReactor: false,
          testClock: clock,
          beforeCodexFailedRootDispatch: Deferred.succeed(reached, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
          ),
        });
        const nextRoot = TurnId.make("failed-at-final-cas");
        harness.sendTurn.mockImplementationOnce(() =>
          Effect.sync(() => {
            harness.runtimeSessions[0] = {
              ...harness.runtimeSessions[0]!,
              status: "ready",
              activeTurnId: undefined,
              codexRootTurnFailure: {
                turnId: nextRoot,
                providerThreadId: "private-native-root",
                observedAt: "2026-01-01T00:00:11.000Z",
                category: "transport",
              },
              updatedAt: "2026-01-01T00:00:11.000Z",
            };
            return { threadId, turnId: nextRoot };
          }),
        );
        await seed(harness);
        await waitForIntent(harness);
        await Effect.runPromise(clock.adjust(1000));
        await Effect.runPromise(Deferred.await(reached));
        if (control === "Stop")
          await Effect.runPromise(
            harness.engine.dispatch({
              type: "thread.session.stop",
              commandId: CommandId.make("cmd-stop-final-failed-root-cas"),
              threadId,
              createdAt: "2026-01-01T00:00:12.000Z",
            }),
          );
        else
          await Effect.runPromise(
            harness.engine.dispatch({
              type: "thread.turn.start",
              commandId: CommandId.make("cmd-new-input-final-failed-root-cas"),
              threadId,
              message: {
                messageId: MessageId.make("new-input-final-failed-root-cas"),
                role: "user",
                text: "New explicit input",
                attachments: [],
              },
              runtimeMode: "full-access",
              interactionMode: "default",
              createdAt: "2026-01-01T00:00:12.000Z",
            }),
          );
        await Effect.runPromise(Deferred.succeed(release, undefined));
        await harness.drain();
        const rows = await Effect.runPromise(harness.sql<{ count: number }>`
        SELECT COUNT(*) AS count FROM projection_turns WHERE thread_id = ${threadId} AND turn_id = ${nextRoot}`);
        expect(rows[0]?.count).toBe(0);
        if (control === "Stop") {
          await waitFor(() => harness.stopSession.mock.calls.length === 1);
          await harness.drain();
        } else {
          await waitFor(() => harness.sendTurn.mock.calls.length === 2);
          await harness.drain();
        }
        expect((await harness.readThreadDetail(threadId))?.latestTurn?.turnId).not.toBe(nextRoot);
      },
    );

    it.each(["thread.turn.interrupt", "thread.session.stop"] as const)(
      "cancels %s during the backoff",
      async (type) => {
        const clock = await makeClock();
        const harness = await createHarness({ startReactor: false, testClock: clock });
        await seed(harness);
        await waitForIntent(harness);
        await Effect.runPromise(
          harness.engine.dispatch({
            type,
            commandId: CommandId.make("cmd-stop-transient"),
            threadId,
            createdAt: "2026-01-01T00:00:05.000Z",
          }),
        );
        await harness.drain();
        await Effect.runPromise(clock.adjust(60000));
        await harness.drain();
        expect(harness.sendTurn).not.toHaveBeenCalled();
        expect(harness.startSession).not.toHaveBeenCalled();
      },
    );

    it.each(["account", "mode", "archive", "delete"] as const)(
      "cancels the transient backoff on an explicit %s control",
      async (control) => {
        const clock = await makeClock();
        const harness = await createHarness({ startReactor: false, testClock: clock });
        await seed(harness);
        await waitForIntent(harness);
        const commandId = CommandId.make(`cmd-transient-control-${control}`);
        if (control === "account")
          await Effect.runPromise(
            harness.engine.dispatch({
              type: "thread.meta.update",
              commandId,
              threadId,
              modelSelection: {
                instanceId: ProviderInstanceId.make("claudeAgent"),
                model: "claude-sonnet-5",
              },
            }),
          );
        else if (control === "mode")
          await Effect.runPromise(
            harness.engine.dispatch({
              type: "thread.runtime-mode.set",
              commandId,
              threadId,
              runtimeMode: "full-access",
              createdAt: "2026-01-01T00:00:05.000Z",
            }),
          );
        else
          await Effect.runPromise(
            harness.engine.dispatch({
              type: control === "archive" ? "thread.archive" : "thread.delete",
              commandId,
              threadId,
            }),
          );
        await harness.drain();
        await Effect.runPromise(clock.adjust(60000));
        await harness.drain();
        expect(harness.sendTurn).not.toHaveBeenCalled();
        const cancelled = await Effect.runPromise(harness.sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM orchestration_events WHERE stream_id = ${threadId}
          AND event_type = 'thread.activity-appended'
          AND json_extract(payload_json, '$.activity.payload.recovery') = 'codex-transient-recovery-cancelled'`);
        expect(cancelled[0]?.count).toBe(1);
      },
    );

    it("rechecks durable Stop after the transient attempt claim is appended", async () => {
      const clock = await makeClock();
      const reached = Effect.runSync(Deferred.make<void>());
      const release = Effect.runSync(Deferred.make<void>());
      const harness = await createHarness({
        startReactor: false,
        testClock: clock,
        beforeRuntimeRecoveryAttemptDispatch: Deferred.succeed(reached, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
        ),
      });
      await seed(harness);
      await waitForIntent(harness);
      await Effect.runPromise(clock.adjust(1000));
      await Effect.runPromise(Deferred.await(reached));
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.stop",
          commandId: CommandId.make("cmd-stop-at-transient-claim"),
          threadId,
          createdAt: "2026-01-01T00:00:06.000Z",
        }),
      );
      await Effect.runPromise(Deferred.succeed(release, undefined));
      await harness.drain();
      expect(harness.sendTurn).not.toHaveBeenCalled();
      const detail = await harness.readThreadDetail(threadId);
      expect(
        detail?.activities.some(
          (activity) =>
            (activity.payload as Record<string, unknown>)?.recovery ===
            "codex-transient-continuation-attempted",
        ),
      ).toBe(true);
      expect(await failedCompletedAt(harness)).toBe("2026-01-01T00:00:04.000Z");
    });

    it("rejects a competing backend's immutable transient claim", async () => {
      const clock = await makeClock();
      const reached = Effect.runSync(Deferred.make<void>());
      const release = Effect.runSync(Deferred.make<void>());
      let intercepted = false;
      const harness = await createHarness({
        startReactor: false,
        testClock: clock,
        beforeRuntimeRecoveryAttemptDispatch: Effect.suspend(() => {
          if (intercepted) return Effect.void;
          intercepted = true;
          return Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(release)));
        }),
      });
      const marker = await seed(harness);
      await waitForIntent(harness);
      await Effect.runPromise(clock.adjust(1000));
      await Effect.runPromise(Deferred.await(reached));
      const events = await Effect.runPromise(
        harness.engine.readEvents(marker.sequence).pipe(Stream.runCollect),
      );
      const intent = events.find(
        (event) =>
          event.type === "thread.turn-start-requested" &&
          event.payload.runtimeRecovery?.sourceEventSequence === marker.sequence,
      );
      if (intent?.type !== "thread.turn-start-requested")
        throw new Error("Missing synthetic transient intent");
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make(`server:runtime-recovery-attempt:${intent.sequence}`),
          threadId,
          activity: {
            id: EventId.make(`runtime-recovery-attempt:${intent.sequence}`),
            kind: "runtime.warning",
            tone: "info",
            summary: "Synthetic winning backend claim",
            turnId: failedRoot,
            payload: {
              recovery: "codex-transient-continuation-attempted",
              sourceEventSequence: marker.sequence,
              attemptOwnerId: "00000000-0000-4000-8000-000000000099",
            },
            createdAt: "2026-01-01T00:00:10.000Z",
          },
          createdAt: "2026-01-01T00:00:10.000Z",
        }),
      );
      await Effect.runPromise(Deferred.succeed(release, undefined));
      await harness.drain();
      expect(harness.sendTurn).not.toHaveBeenCalled();
      expect(harness.startSession).not.toHaveBeenCalled();
    });

    it.each(["same root", "steer", "correlated", "foreign thread"] as const)(
      "parks a contradictory %s ACK without another paid send",
      async (kind) => {
        const clock = await makeClock();
        const harness = await createHarness({ startReactor: false, testClock: clock });
        harness.sendTurn.mockImplementationOnce(() =>
          Effect.succeed({
            threadId: kind === "foreign thread" ? ThreadId.make("foreign-thread") : threadId,
            turnId: kind === "same root" ? failedRoot : TurnId.make("contradictory-ack"),
            ...(kind === "steer" ? { deliveryKind: "steer" as const } : {}),
            ...(kind === "correlated" ? { clientCorrelationId: "foreign-correlation" } : {}),
          }),
        );
        await seed(harness);
        await waitForIntent(harness);
        await Effect.runPromise(clock.adjust(1000));
        await waitFor(() => harness.sendTurn.mock.calls.length === 1);
        await harness.drain();
        await Effect.runPromise(clock.adjust(60000));
        await harness.drain();
        expect(harness.sendTurn).toHaveBeenCalledTimes(1);
        const detail = await harness.readThreadDetail(threadId);
        expect(
          detail?.activities.some(
            (activity) =>
              (activity.payload as Record<string, unknown>)?.recovery ===
              "codex-transient-recovery-uncertain",
          ),
        ).toBe(true);
        expect(
          detail?.activities.some(
            (activity) =>
              (activity.payload as Record<string, unknown>)?.recovery ===
              "codex-transient-continuation-accepted",
          ),
        ).toBe(false);
        expect(await failedCompletedAt(harness)).toBe("2026-01-01T00:00:04.000Z");
      },
    );

    it("holds the ordered Stop until the exact interrupted recovery finalizer closes", async () => {
      const clock = await makeClock();
      const harness = await createHarness({ startReactor: false, testClock: clock });
      const finalizerEntered = Effect.runSync(Deferred.make<void>());
      const releaseFinalizer = Effect.runSync(Deferred.make<void>());
      // The exact owned gate must also release if the test is interrupted.
      await harness.addFixtureFinalizer(Deferred.succeed(releaseFinalizer, undefined));
      harness.sendTurn.mockImplementationOnce(() =>
        Effect.never.pipe(
          Effect.ensuring(
            Deferred.succeed(finalizerEntered, undefined).pipe(
              Effect.andThen(Deferred.await(releaseFinalizer)),
            ),
          ),
        ),
      );
      await seed(harness);
      await waitForIntent(harness);
      await Effect.runPromise(clock.adjust(1000));
      await waitFor(() => harness.sendTurn.mock.calls.length === 1);
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.stop",
          commandId: CommandId.make("cmd-stop-held-recovery-finalizer"),
          threadId,
          createdAt: "2026-01-01T00:00:06.000Z",
        }),
      );
      try {
        await harness.awaitOwnedObserver(Deferred.await(finalizerEntered));
        // Durable Stop has been admitted, but its provider effect cannot race
        // the still-owned finalizer or require the 30-second paid deadline.
        expect(harness.stopSession).not.toHaveBeenCalled();
        expect(harness.sendTurn).toHaveBeenCalledTimes(1);
      } finally {
        await Effect.runPromise(Deferred.succeed(releaseFinalizer, undefined));
      }
      await waitFor(() => harness.stopSession.mock.calls.length === 1);
      await harness.drain();
      expect(harness.stopSession).toHaveBeenCalledTimes(1);
      expect(harness.sendTurn).toHaveBeenCalledTimes(1);
    });

    it.each(["Stop", "newer input"] as const)(
      "revokes a hanging recovery ACK promptly for %s",
      async (control) => {
        const clock = await makeClock();
        const harness = await createHarness({ startReactor: false, testClock: clock });
        const cancelled = Effect.runSync(Deferred.make<void>());
        const release = Effect.runSync(Deferred.make<void>());
        harness.sendTurn.mockImplementationOnce(() =>
          Deferred.await(release).pipe(
            Effect.as({ threadId, turnId: TurnId.make("late-untrusted-ack") }),
            Effect.ensuring(Deferred.succeed(cancelled, undefined)),
          ),
        );
        await seed(harness);
        await waitForIntent(harness);
        await Effect.runPromise(clock.adjust(1000));
        await waitFor(() => harness.sendTurn.mock.calls.length === 1);
        if (control === "Stop")
          await Effect.runPromise(
            harness.engine.dispatch({
              type: "thread.session.stop",
              commandId: CommandId.make("cmd-stop-hanging-recovery"),
              threadId,
              createdAt: "2026-01-01T00:00:06.000Z",
            }),
          );
        else
          await Effect.runPromise(
            harness.engine.dispatch({
              type: "thread.turn.start",
              commandId: CommandId.make("cmd-new-input-hanging-recovery"),
              threadId,
              message: {
                messageId: MessageId.make("new-input-after-recovery"),
                role: "user",
                text: "Use this newly authorized input instead.",
                attachments: [],
              },
              runtimeMode: "full-access",
              interactionMode: "default",
              createdAt: "2026-01-01T00:00:06.000Z",
            }),
          );
        // No clock advancement to the30s ACK deadline: control cancellation
        // releases the global worker and lets the existing command path run.
        await Effect.runPromise(Deferred.await(cancelled));
        await harness.drain();
        try {
          if (control === "Stop") {
            await waitFor(() => harness.stopSession.mock.calls.length === 1);
            await harness.drain();
            expect(harness.stopSession).toHaveBeenCalledTimes(1);
            expect(harness.sendTurn).toHaveBeenCalledTimes(1);
          } else {
            await waitFor(() => harness.sendTurn.mock.calls.length === 2);
            await harness.drain();
            expect(harness.sendTurn.mock.calls[1]?.[0]).toMatchObject({
              input: "Use this newly authorized input instead.",
            });
            expect(harness.sendTurn.mock.calls[1]?.[0]).not.toHaveProperty("expectedFailedRoot");
          }
        } catch (error) {
          // Failure-only synthetic phase observations: no prompts, native IDs or
          // arbitrary errors. A durable control and paid cancellation do not
          // imply that the ordered provider worker has admitted the control.
          const detail = await harness.readThreadDetail(threadId);
          const observations = await Effect.runPromise(
            harness.sql<{
              readonly type: string;
              readonly count: number;
            }>`SELECT event_type AS type, COUNT(*) AS count FROM orchestration_events WHERE stream_id = ${threadId} AND event_type IN ('thread.session-stop-requested', 'thread.turn-start-requested') GROUP BY event_type`,
          );
          await Effect.runPromise(
            Effect.logInfo("synthetic phased stop failure", {
              control,
              sessionStatus: detail?.session?.status ?? "missing",
              cancelCalls: harness.cancelFailedRootRecovery.mock.calls.length,
              stopCalls: harness.stopSession.mock.calls.length,
              sendCalls: harness.sendTurn.mock.calls.length,
              retiredMarker:
                detail?.activities.some(
                  (activity) =>
                    (activity.payload as Record<string, unknown>)?.recovery ===
                      "codex-transient-preparation" &&
                    (activity.payload as Record<string, unknown>)?.phase === "retired",
                ) ?? false,
              controls: observations,
            }).pipe(Effect.catchCause(() => Effect.void)),
          );
          throw error;
        }
        await Effect.runPromise(Deferred.succeed(release, undefined));
        await harness.drain();
        const detail = await harness.readThreadDetail(threadId);
        expect(detail?.latestTurn?.turnId).not.toBe("late-untrusted-ack");
        expect(
          detail?.activities.some(
            (activity) =>
              (activity.payload as Record<string, unknown>)?.recovery ===
              "codex-transient-continuation-accepted",
          ),
        ).toBe(false);
      },
    );

    it.each([
      "unknown category",
      "replacement runtime",
      "new native root",
      "foreign account",
    ] as const)("never submits from %s evidence", async (scenario) => {
      const clock = await makeClock();
      const harness = await createHarness({ startReactor: false, testClock: clock });
      await seed(harness);
      await waitForIntent(harness);
      const live = harness.runtimeSessions[0]!;
      harness.runtimeSessions[0] =
        scenario === "unknown category"
          ? {
              ...live,
              codexRootTurnFailure: { ...live.codexRootTurnFailure!, category: undefined },
            }
          : scenario === "replacement runtime"
            ? {
                ...live,
                subagentRuntimeId: SubagentRuntimeId.make("00000000-0000-4000-8000-000000000999"),
              }
            : scenario === "foreign account"
              ? { ...live, providerInstanceId: ProviderInstanceId.make("peer") }
              : {
                  ...live,
                  codexRootTurnFailure: {
                    ...live.codexRootTurnFailure!,
                    turnId: TurnId.make("new-native-root"),
                  },
                };
      await Effect.runPromise(clock.adjust(1000));
      await harness.drain();
      expect(harness.sendTurn).not.toHaveBeenCalled();
      expect(harness.startSession).not.toHaveBeenCalled();
      expect(harness.steerTurn).not.toHaveBeenCalled();
    });

    it("retries preparation beyond native's finite budget but never retries an unknown paid submission", async () => {
      const clock = await makeClock();
      const harness = await createHarness({ startReactor: false, testClock: clock });
      await seed(harness);
      await waitForIntent(harness);
      const original = harness.listSessions.getMockImplementation()!;
      harness.listSessions.mockImplementation(() =>
        Effect.die(new Error("synthetic inventory failure")),
      );
      for (let i = 0; i < 10; i += 1) {
        await Effect.runPromise(clock.adjust(60000));
        await harness.drain();
      }
      expect(harness.sendTurn).not.toHaveBeenCalled();
      harness.listSessions.mockImplementation(original);
      harness.sendTurn.mockImplementationOnce(() =>
        Effect.die(new Error("uncertain synthetic ACK")),
      );
      await Effect.runPromise(clock.adjust(60000));
      await waitFor(() => harness.sendTurn.mock.calls.length === 1);
      await harness.drain();
      await Effect.runPromise(clock.adjust(60000));
      await harness.drain();
      expect(harness.sendTurn).toHaveBeenCalledTimes(1);
      const nextRoot = TurnId.make("unknown-ack-failed-root");
      await recordFailure(harness, nextRoot);
      await harness.drain();
      await Effect.runPromise(clock.adjust(60000));
      await harness.drain();
      expect(harness.sendTurn).toHaveBeenCalledTimes(1);
      const rows = await Effect.runPromise(harness.sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM orchestration_codex_transient_recovery_intents WHERE source_kind = 'intent'`);
      expect(rows[0]?.count).toBe(1);
    });
  });

  describe("verified runtime ownership-loss recovery", () => {
    const threadId = ThreadId.make("thread-1");
    const lostTurnId = asTurnId("turn-before-verified-runtime-loss");
    const lostAt = "2026-01-01T00:00:04.000Z";
    const originalText = "Apply the original accepted changes exactly once.";
    const queuedText = "Also keep the additional saved requirement.";
    const queuedMessageId = asMessageId("message-parked-before-runtime-loss");

    async function createRecoveryTestClock(): Promise<TestClock.TestClock> {
      const clockScope = await Effect.runPromise(Scope.make());
      testClockScope = clockScope;
      const clock = await Effect.runPromise(TestClock.make().pipe(Scope.provide(clockScope)));
      await Effect.runPromise(
        clock.setTime(Date.parse("2026-01-01T00:00:10.000Z")).pipe(Scope.provide(clockScope)),
      );
      // The beta TestClock factory's inferred methods retain their scope
      // requirement; bind that scope explicitly for this Promise-based suite.
      return {
        ...clock,
        adjust: (duration) => clock.adjust(duration).pipe(Scope.provide(clockScope)),
        setTime: (timestamp) => clock.setTime(timestamp).pipe(Scope.provide(clockScope)),
      };
    }

    // Seed the same durable ordering produced by ingestion, without a live
    // reactor that could consume the old accepted prompt or parked steer.
    // Only the final server-owned marker grants automatic recovery authority.
    async function seedLoss(
      harness: Awaited<ReturnType<typeof createHarness>>,
      options?: { readonly queuedInput?: boolean; readonly startBeforeMarker?: boolean },
    ) {
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-original-before-runtime-loss"),
          threadId,
          message: {
            messageId: asMessageId("original-accepted-before-runtime-loss"),
            role: "user",
            text: originalText,
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "full-access",
          createdAt: "2026-01-01T00:00:01.000Z",
        }),
      );
      await harness.setRunningCodexTurn(lostTurnId, "2026-01-01T00:00:02.000Z");
      if (options?.queuedInput) {
        const intent = await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.turn.steer",
            commandId: CommandId.make("cmd-parked-input-before-runtime-loss"),
            threadId,
            message: {
              messageId: queuedMessageId,
              role: "user",
              text: queuedText,
              attachments: [],
            },
            createdAt: "2026-01-01T00:00:03.000Z",
          }),
        );
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.activity.append",
            commandId: CommandId.make("server:parked-input-before-runtime-loss"),
            threadId,
            activity: {
              id: EventId.make("activity-parked-input-before-runtime-loss"),
              kind: "provider.turn.steer.failed",
              tone: "error",
              summary: "Saved input is awaiting provider recovery",
              turnId: lostTurnId,
              payload: {
                provider: "codex",
                messageId: queuedMessageId,
                intentSequence: intent.sequence,
                retryableFollowUp: true,
                retryAfter: "active-turn",
                recoveryBarrier: "provider-liveness-unknown",
              },
              createdAt: "2026-01-01T00:00:03.500Z",
            },
            createdAt: "2026-01-01T00:00:03.500Z",
          }),
        );
      }
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("server:session-stopped-for-runtime-loss"),
          threadId,
          session: {
            threadId,
            status: "stopped",
            providerName: "codex",
            providerInstanceId: ProviderInstanceId.make("codex"),
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: lostAt,
          },
          createdAt: lostAt,
        }),
      );
      harness.runtimeSessions.length = 0;
      if (options?.startBeforeMarker) await harness.startReactor();
      return Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make("server:verified-runtime-loss"),
          threadId,
          activity: {
            id: EventId.make("activity-verified-runtime-loss"),
            kind: "runtime.warning",
            tone: "info",
            turnId: lostTurnId,
            summary: "Provider runtime ownership was lost",
            payload: { recovery: "provider-runtime-ownership-lost", sessionUpdatedAt: lostAt },
            createdAt: lostAt,
          },
          createdAt: lostAt,
        }),
      );
    }

    async function interrupt(harness: Awaited<ReturnType<typeof createHarness>>) {
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.interrupt",
          commandId: CommandId.make("cmd-stop-runtime-recovery"),
          threadId,
          turnId: lostTurnId,
          createdAt: "2026-01-01T00:00:05.000Z",
        }),
      );
    }

    it("continues once with the preserved Max model, without replaying the accepted prompt", async () => {
      const modelSelection = createModelSelection(ProviderInstanceId.make("codex"), "gpt-6-astra", [
        { id: "reasoningEffort", value: "max" },
      ]);
      const harness = await createHarness({
        startReactor: false,
        threadModelSelection: modelSelection,
      });
      const loss = await seedLoss(harness, { startBeforeMarker: true });
      await waitFor(() => harness.sendTurn.mock.calls.length === 1);
      await harness.drain();

      expect(harness.startSession).toHaveBeenCalledTimes(1);
      expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
        threadId,
        modelSelection,
        providerInstanceId: modelSelection.instanceId,
      });
      expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
        threadId,
        modelSelection,
        allowActiveTurnSteerFallback: false,
        input: expect.stringContaining("Continue the unfinished request"),
      });
      expect(encodeJsonString(harness.sendTurn.mock.calls[0]?.[0])).not.toContain(originalText);
      const events = await Effect.runPromise(
        harness.engine.readEvents(loss.sequence).pipe(Stream.runCollect),
      );
      expect(events.find((event) => event.type === "thread.turn-start-requested")).toMatchObject({
        payload: {
          runtimeRecovery: {
            sourceEventSequence: loss.sequence,
            turnId: lostTurnId,
            sessionUpdatedAt: lostAt,
          },
        },
      });
    });

    it("delivers the exact parked input instead of a synthetic continuation or a duplicate bubble", async () => {
      const harness = await createHarness({ startReactor: false });
      await seedLoss(harness, { queuedInput: true });
      await harness.startReactor();
      await waitFor(() => harness.sendTurn.mock.calls.length === 1);
      await harness.drain();
      expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
        threadId,
        messageId: queuedMessageId,
        input: queuedText,
      });
      expect(harness.steerTurn).not.toHaveBeenCalled();
      const detail = await harness.readThreadDetail(threadId);
      expect(detail?.messages.filter((message) => message.id === queuedMessageId)).toHaveLength(1);
    });

    it.each(["thread.turn.interrupt", "thread.session.stop"] as const)(
      "does not reconnect when %s was persisted after the loss marker",
      async (type) => {
        const harness = await createHarness({ startReactor: false });
        await seedLoss(harness);
        await Effect.runPromise(
          harness.engine.dispatch({
            type,
            commandId: CommandId.make("cmd-durable-stop-after-runtime-loss"),
            threadId,
            createdAt: "2026-01-01T00:00:05.000Z",
          }),
        );
        await harness.startReactor();
        await harness.drain();
        expect(harness.startSession).not.toHaveBeenCalled();
        expect(harness.sendTurn).not.toHaveBeenCalled();
      },
    );

    it("rechecks durable Stop after native session materialization", async () => {
      const harness = await createHarness({ startReactor: false });
      await seedLoss(harness);
      const release = Effect.runSync(Deferred.make<void>());
      const startSession = harness.startSession.getMockImplementation()!;
      harness.startSession.mockImplementationOnce((thread, request) =>
        Deferred.await(release).pipe(Effect.flatMap(() => startSession(thread, request))),
      );
      await harness.startReactor();
      await waitFor(() => harness.startSession.mock.calls.length === 1);
      await interrupt(harness);
      await Effect.runPromise(Deferred.succeed(release, undefined));
      await harness.drain();
      expect(harness.sendTurn).not.toHaveBeenCalled();
    });

    it("rechecks durable Stop after the pre-I/O attempt marker is appended", async () => {
      const markerReached = Effect.runSync(Deferred.make<void>());
      const release = Effect.runSync(Deferred.make<void>());
      const harness = await createHarness({
        startReactor: false,
        beforeRuntimeRecoveryAttemptDispatch: Deferred.succeed(markerReached, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
        ),
      });
      await seedLoss(harness);
      await harness.startReactor();
      await Effect.runPromise(Deferred.await(markerReached));
      await interrupt(harness);
      await Effect.runPromise(Deferred.succeed(release, undefined));
      await harness.drain();
      expect(harness.sendTurn).not.toHaveBeenCalled();
      expect(
        (await harness.readThreadDetail(threadId))?.activities.some(
          (activity) =>
            (activity.payload as Readonly<Record<string, unknown>> | undefined)?.recovery ===
            "provider-runtime-continuation-attempted",
        ),
      ).toBe(true);
    });

    it("lets newer user input supersede a continuation during native materialization", async () => {
      const harness = await createHarness({ startReactor: false });
      await seedLoss(harness);
      const release = Effect.runSync(Deferred.make<void>());
      const startSession = harness.startSession.getMockImplementation()!;
      harness.startSession.mockImplementationOnce((thread, request) =>
        Deferred.await(release).pipe(Effect.flatMap(() => startSession(thread, request))),
      );
      await harness.startReactor();
      await waitFor(() => harness.startSession.mock.calls.length === 1);
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-newer-input-during-reconnect"),
          threadId,
          message: {
            messageId: asMessageId("newer-input-during-reconnect"),
            role: "user",
            text: "Use this newer request instead.",
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "full-access",
          createdAt: DateTime.formatIso(DateTime.nowUnsafe()),
        }),
      );
      await Effect.runPromise(Deferred.succeed(release, undefined));
      await harness.drain();
      await waitFor(() => harness.sendTurn.mock.calls.length === 1);
      await harness.drain();
      expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
        input: "Use this newer request instead.",
      });
    });

    it("does not send when another backend wins the same durable recovery attempt", async () => {
      const markerReached = Effect.runSync(Deferred.make<void>());
      const release = Effect.runSync(Deferred.make<void>());
      let interceptedFirstAttempt = false;
      const harness = await createHarness({
        startReactor: false,
        beforeRuntimeRecoveryAttemptDispatch: Effect.suspend(() => {
          // Only suspend the local worker. The competing backend's append
          // below must be able to commit while this worker remains paused.
          if (interceptedFirstAttempt) return Effect.void;
          interceptedFirstAttempt = true;
          return Deferred.succeed(markerReached, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
          );
        }),
      });
      const loss = await seedLoss(harness);
      await harness.startReactor();
      await Effect.runPromise(Deferred.await(markerReached));
      const events = await Effect.runPromise(
        harness.engine.readEvents(loss.sequence).pipe(Stream.runCollect),
      );
      const recoveryIntent = events.find(
        (event) =>
          event.type === "thread.turn-start-requested" &&
          event.payload.runtimeRecovery?.sourceEventSequence === loss.sequence,
      );
      if (recoveryIntent?.type !== "thread.turn-start-requested") {
        throw new Error("Expected the admitted runtime recovery intent before its attempt.");
      }
      const winningOwnerId = "00000000-0000-4000-8000-000000000099";
      const createdAt = DateTime.formatIso(DateTime.nowUnsafe());
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make(`server:runtime-recovery-attempt:${recoveryIntent.sequence}`),
          threadId,
          activity: {
            id: EventId.make(`runtime-recovery-attempt:${recoveryIntent.sequence}`),
            kind: "runtime.warning",
            tone: "info",
            summary: "Continuing interrupted provider work",
            turnId: lostTurnId,
            payload: {
              recovery: "provider-runtime-continuation-attempted",
              sourceEventSequence: loss.sequence,
              attemptOwnerId: winningOwnerId,
            },
            createdAt,
          },
          createdAt,
        }),
      );
      // The local stable command now resolves to the other backend's receipt.
      // Its post-append owner readback must reject that receipt as permission
      // to send, even though all ordinary Stop/new-input fences still allow it.
      await Effect.runPromise(Deferred.succeed(release, undefined));
      await harness.drain();
      expect(harness.startSession).toHaveBeenCalledTimes(1);
      expect(harness.sendTurn).not.toHaveBeenCalled();
      expect(
        (await harness.readThreadDetail(threadId))?.activities.filter(
          (activity) =>
            (activity.payload as Readonly<Record<string, unknown>> | undefined)?.recovery ===
            "provider-runtime-continuation-attempted",
        ),
      ).toMatchObject([{ payload: { attemptOwnerId: winningOwnerId } }]);
    });

    it("does not duplicate an ambiguous send when startup recovery runs again", async () => {
      const harness = await createHarness({ startReactor: false });
      await seedLoss(harness);
      harness.sendTurn.mockImplementationOnce(() =>
        Effect.fail(
          new ProviderAdapterRequestError({
            provider: "codex",
            method: "sendTurn",
            detail: "Acknowledgement transport disconnected",
          }),
        ),
      );
      await harness.startReactor();
      await waitFor(
        async () =>
          (await harness.readThreadDetail(threadId))?.activities.some(
            (activity) => activity.summary === "Provider continuation needs reconciliation",
          ) === true,
      );
      expect(harness.sendTurn).toHaveBeenCalledTimes(1);
      // Re-run the real startup scan against the same durable attempted marker.
      // A new subscription cannot license another provider request.
      await harness.startReactor();
      await harness.drain();
      expect(harness.sendTurn).toHaveBeenCalledTimes(1);
      expect(harness.startSession).toHaveBeenCalledTimes(1);
    });

    it.each(["unknown inventory", "new native turn", "later Stop"] as const)(
      "keeps unbound newer input saved across %s without sending or steering it",
      async (barrier) => {
        const harness = await createHarness({ startReactor: false });
        await seedLoss(harness);
        const release = Effect.runSync(Deferred.make<void>());
        const startSession = harness.startSession.getMockImplementation()!;
        harness.startSession.mockImplementationOnce((thread, request) =>
          Deferred.await(release).pipe(
            Effect.flatMap(() => startSession(thread, request)),
            Effect.map((session) => {
              if (barrier !== "new native turn") return session;
              const running: ProviderSession = {
                ...session,
                status: "running",
                activeTurnId: asTurnId("unrelated-new-native-turn"),
              };
              harness.runtimeSessions.splice(0, harness.runtimeSessions.length, running);
              return running;
            }),
          ),
        );
        await harness.startReactor();
        await waitFor(() => harness.startSession.mock.calls.length === 1);
        const messageId = asMessageId("unbound-newer-input-with-barrier");
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.turn.start",
            commandId: CommandId.make("cmd-unbound-newer-input-with-barrier"),
            threadId,
            message: {
              messageId,
              role: "user",
              text: "Keep this newer request safe.",
              attachments: [],
            },
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            runtimeMode: "full-access",
            createdAt: DateTime.formatIso(DateTime.nowUnsafe()),
          }),
        );
        if (barrier === "later Stop") await interrupt(harness);
        if (barrier === "unknown inventory") {
          harness.listSessions.mockImplementation(() =>
            Effect.die(new Error("Inventory inconclusive")),
          );
        }
        await Effect.runPromise(Deferred.succeed(release, undefined));
        await harness.drain();
        await waitFor(
          async () =>
            (await harness.readThreadDetail(threadId))?.activities.some(
              (activity) =>
                activity.kind === "provider.turn.steer.failed" &&
                (activity.payload as Readonly<Record<string, unknown>> | undefined)?.messageId ===
                  messageId,
            ) === true,
        );
        expect(harness.sendTurn).not.toHaveBeenCalled();
        expect(harness.steerTurn).not.toHaveBeenCalled();
        const detail = await harness.readThreadDetail(threadId);
        expect(detail?.messages.filter((message) => message.id === messageId)).toHaveLength(1);
      },
    );

    it("recovers an admitted but unattempted continuation on backend startup", async () => {
      const harness = await createHarness({ startReactor: false });
      const loss = await seedLoss(harness);
      const messageId = asMessageId("recovery-admitted-before-restart");
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("server:recovery-admitted-before-restart"),
          threadId,
          message: {
            messageId,
            role: "user",
            text: "Continue the unfinished saved work.",
            attachments: [],
          },
          runtimeMode: "full-access",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeRecovery: {
            sourceEventSequence: loss.sequence,
            turnId: lostTurnId,
            sessionUpdatedAt: lostAt,
          },
          createdAt: "2026-01-01T00:00:05.000Z",
        }),
      );
      await harness.startReactor();
      await waitFor(() => harness.sendTurn.mock.calls.length === 1);
      await harness.drain();
      expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
        messageId,
        input: "Continue the unfinished saved work.",
      });
      expect(harness.startSession).toHaveBeenCalledTimes(1);
    });

    it("does not resurrect running state when Stop commits before a delayed send acknowledgement", async () => {
      const harness = await createHarness({ startReactor: false });
      await seedLoss(harness);
      const release = Effect.runSync(Deferred.make<void>());
      const acceptedTurnId = asTurnId("accepted-runtime-recovery-turn");
      harness.sendTurn.mockImplementationOnce(() =>
        Deferred.await(release).pipe(
          Effect.as({
            threadId,
            turnId: acceptedTurnId,
          }),
        ),
      );
      await harness.startReactor();
      await waitFor(() => harness.sendTurn.mock.calls.length === 1);
      await interrupt(harness);
      await Effect.runPromise(Deferred.succeed(release, undefined));
      await harness.drain();
      expect(harness.sendTurn).toHaveBeenCalledTimes(1);
      expect(harness.interruptTurn).toHaveBeenCalledTimes(1);
      const detail = await harness.readThreadDetail(threadId);
      expect(detail?.session?.status).not.toBe("running");
      expect(detail?.session?.activeTurnId).not.toBe(acceptedTurnId);
    });

    it("retries inconclusive preparation with capped backoff without blocking Stop", async () => {
      const clock = await createRecoveryTestClock();
      const registered = Effect.runSync(Queue.unbounded<number>());
      const testClock = {
        ...clock,
        sleep: (duration: Duration.Duration) =>
          Effect.gen(function* () {
            const sleeping = yield* clock
              .sleep(duration)
              .pipe(Effect.forkChild({ startImmediately: true }));
            // The original sleep has installed its latch before this receipt.
            const delayMs = Duration.toMillis(duration);
            if ([1_000, 2_000, 4_000].includes(delayMs)) yield* Queue.offer(registered, delayMs);
            yield* Fiber.join(sleeping);
          }),
      };
      const harness = await createHarness({ startReactor: false, testClock });
      harness.startSession.mockImplementation(() =>
        Effect.die(new Error("Preparation unavailable")),
      );
      await seedLoss(harness, { startBeforeMarker: true });
      await waitFor(() => harness.startSession.mock.calls.length === 1);
      await harness.drain();

      // Each failed preparation completes the serial work item and registers
      // one scoped timer. Observe the first retries here; the pure policy table
      // covers the cap without replaying a minute of timers in this fixture.
      const delays = [1_000, 2_000];
      for (const [index, delayMs] of delays.entries()) {
        expect(await Effect.runPromise(Queue.take(registered))).toBe(delayMs);
        await Effect.runPromise(testClock.adjust(delayMs - 1));
        await harness.drain();
        expect(harness.startSession).toHaveBeenCalledTimes(index + 1);
        await Effect.runPromise(testClock.adjust(1));
        await waitFor(() => harness.startSession.mock.calls.length === index + 2);
        await harness.drain();
      }
      expect(await Effect.runPromise(Queue.take(registered))).toBe(4_000);
      await interrupt(harness);
      await harness.drain();
      expect(harness.interruptTurn).toHaveBeenCalledTimes(1);
      await Effect.runPromise(testClock.adjust(60_000));
      await harness.drain();
      expect(harness.startSession).toHaveBeenCalledTimes(delays.length + 1);
      expect(harness.sendTurn).not.toHaveBeenCalled();
    });

    it("retries an inconclusive post-materialization inventory without a duplicate native start", async () => {
      const testClock = await createRecoveryTestClock();
      const harness = await createHarness({ startReactor: false, testClock });
      const startSession = harness.startSession.getMockImplementation()!;
      harness.startSession.mockImplementationOnce((thread, request) => {
        // This failure is armed only once native resume has succeeded. It
        // must be treated as unknown ownership, not empty provider inventory.
        harness.listSessions.mockImplementationOnce(() =>
          Effect.die(new Error("Inventory unavailable")),
        );
        return startSession(thread, request);
      });
      await seedLoss(harness, { startBeforeMarker: true });
      await waitFor(() => harness.startSession.mock.calls.length === 1);
      await harness.drain();
      expect(harness.sendTurn).not.toHaveBeenCalled();
      await Effect.runPromise(testClock.adjust(1_000));
      await waitFor(() => harness.sendTurn.mock.calls.length === 1);
      await harness.drain();
      expect(harness.startSession).toHaveBeenCalledTimes(1);
    });

    it("does not send a synthetic continuation when native resume restores running work", async () => {
      const harness = await createHarness({ startReactor: false });
      await seedLoss(harness);
      const startSession = harness.startSession.getMockImplementation()!;
      const nativeTurnId = asTurnId("native-resumed-running-turn");
      harness.startSession.mockImplementationOnce((thread, request) =>
        startSession(thread, request).pipe(
          Effect.map((session) => {
            const running: ProviderSession = {
              ...session,
              status: "running",
              activeTurnId: nativeTurnId,
            };
            harness.runtimeSessions.splice(0, harness.runtimeSessions.length, running);
            return running;
          }),
        ),
      );
      await harness.startReactor();
      await waitFor(() => harness.startSession.mock.calls.length === 1);
      await harness.drain();
      expect(harness.sendTurn).not.toHaveBeenCalled();
      expect((await harness.readThreadDetail(threadId))?.session).toMatchObject({
        status: "running",
        activeTurnId: nativeTurnId,
      });
    });
  });

  it("passes a bounded existing Cafe title into Claude session startup", async () => {
    const harness = await createHarness({
      threadModelSelection: createModelSelection(
        ProviderInstanceId.make("claudeAgent"),
        "claude-sonnet-5",
      ),
    });
    const title = `Cafe task ${"x".repeat(PROVIDER_SESSION_TITLE_MAX_CHARS)}`;
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-native-title-seed"),
        threadId: ThreadId.make("thread-1"),
        title,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-start-native-title"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-native-title"),
          role: "user",
          text: "Perform the requested task.",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      provider: "claudeAgent",
      title: title.slice(0, PROVIDER_SESSION_TITLE_MAX_CHARS),
    });
    expect(harness.generateThreadTitle).not.toHaveBeenCalled();
  });

  it("deduplicates manual compaction without sending a user prompt", async () => {
    const harness = await createHarness({ manualCompaction: "supported" });
    const threadId = ThreadId.make("thread-1");
    await harness.setRunningCodexTurn(TurnId.make("previous-turn"), "2026-01-01T00:00:01.000Z");
    await harness.markThreadReady();
    const command = {
      type: "thread.compact" as const,
      commandId: CommandId.make("cmd-compact-1"),
      threadId,
      providerInstanceId: ProviderInstanceId.make("codex"),
      createdAt: "2026-01-01T00:00:02.000Z",
    };
    harness.compactThread.mockImplementation(() =>
      Effect.promise(async () => {
        const thread = await harness.readThreadDetail(threadId);
        expect(
          thread?.activities.some((activity) => activity.kind === "provider.compaction.requested"),
        ).toBe(true);
      }),
    );
    await Effect.runPromise(harness.engine.dispatch(command));
    await Effect.runPromise(harness.engine.dispatch(command));
    await harness.drain();
    expect(harness.compactThread).toHaveBeenCalledTimes(1);
    const feedback = (await harness.readThreadDetail(threadId))?.activities.filter(
      (activity) => activity.kind === "provider.compaction.requested",
    );
    expect(feedback).toHaveLength(1);
    expect(feedback?.[0]?.payload).toMatchObject({ operationId: command.commandId });
    expect(harness.compactThread).toHaveBeenCalledWith({
      threadId,
      providerInstanceId: ProviderInstanceId.make("codex"),
      operationId: command.commandId,
    });
    expect(harness.sendTurn).not.toHaveBeenCalled();
  });

  it("rejects compaction during active turns and for a different provider instance", async () => {
    const harness = await createHarness({ manualCompaction: "supported" });
    const threadId = ThreadId.make("thread-1");
    await harness.setRunningCodexTurn(TurnId.make("active-turn"), "2026-01-01T00:00:01.000Z");
    const command = {
      type: "thread.compact" as const,
      commandId: CommandId.make("cmd-compact-busy"),
      threadId,
      providerInstanceId: ProviderInstanceId.make("codex"),
      createdAt: "2026-01-01T00:00:02.000Z",
    };
    await expect(Effect.runPromise(harness.engine.dispatch(command))).rejects.toThrow(
      "Wait for the current turn",
    );
    await harness.markThreadReady();
    await expect(
      Effect.runPromise(
        harness.engine.dispatch({
          ...command,
          commandId: CommandId.make("cmd-compact-wrong-instance"),
          providerInstanceId: ProviderInstanceId.make("opencode"),
        }),
      ),
    ).rejects.toThrow("existing Codex, OpenCode or Axiom");
    expect(harness.compactThread).not.toHaveBeenCalled();
  });

  it("records a visible failure when an adopted daemon lacks compaction support", async () => {
    const harness = await createHarness();
    await harness.setRunningCodexTurn(TurnId.make("previous-turn"), "2026-01-01T00:00:01.000Z");
    await harness.markThreadReady();
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.compact",
        commandId: CommandId.make("cmd-compact-unsupported"),
        threadId: ThreadId.make("thread-1"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );
    await harness.drain();
    const detail = await harness.readThreadDetail(ThreadId.make("thread-1"));
    expect(
      detail?.activities.some((activity) => activity.kind === "provider.compaction.failed"),
    ).toBe(true);
    expect(harness.compactThread).not.toHaveBeenCalled();
  });

  it("replaces a Codex goal with an ordered clear then active unbudgeted set", async () => {
    const harness = await createHarness({ threadGoals: "supported" });
    const threadId = ThreadId.make("thread-1");

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.goal.set",
        commandId: CommandId.make("cmd-goal-create"),
        threadId,
        objective: "First objective",
        status: "active",
        tokenBudget: 10_000,
        expectedUpdatedAt: null,
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );

    await waitFor(async () => {
      const readModel = await harness.readModel();
      return readModel.threads.some(
        (thread) => thread.id === threadId && thread.goal?.objective === "First objective",
      );
    });
    const firstReadModel = await harness.readModel();
    const firstGoal = firstReadModel.threads.find((thread) => thread.id === threadId)?.goal;
    expect(firstGoal).toBeDefined();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.goal.set",
        commandId: CommandId.make("cmd-goal-replace"),
        threadId,
        objective: "Replacement objective",
        replaceExisting: true,
        expectedUpdatedAt: firstGoal?.updatedAt ?? null,
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );

    await waitFor(async () => {
      const readModel = await harness.readModel();
      return readModel.threads.some(
        (thread) => thread.id === threadId && thread.goal?.objective === "Replacement objective",
      );
    });

    expect(harness.goalOperations).toEqual(["set", "clear", "set"]);
    expect(harness.setGoal.mock.calls[1]?.[0]).toEqual({
      threadId,
      objective: "Replacement objective",
      status: "active",
      tokenBudget: null,
    });
    const readModel = await harness.readModel();
    expect(readModel.threads.find((thread) => thread.id === threadId)?.goal).toMatchObject({
      objective: "Replacement objective",
      status: "active",
      tokenBudget: null,
      tokensUsed: 0,
      timeUsedSeconds: 0,
    });
  });

  it("clears interrupted turn starts on startup without resending provider work", async () => {
    const harness = await createHarness({ startReactor: false });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-before-restart"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-before-restart"),
          role: "user",
          text: "hello before restart",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    expect(harness.sendTurn).not.toHaveBeenCalled();
    await harness.startReactor();

    await waitFor(async () => {
      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      return (
        thread?.session?.status === "ready" &&
        thread.session.activeTurnId === null &&
        thread.activities.some((activity) => activity.kind === "provider.turn.start.failed")
      );
    });
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.session?.lastError).toContain("before a provider turn started");
    expect(harness.sendTurn).not.toHaveBeenCalled();
  });

  it.each([
    { observedContext: undefined, observedCompaction: undefined },
    { observedContext: null, observedCompaction: null },
    { observedContext: 600_000, observedCompaction: 150_000 },
  ])(
    "adopts exact observed context/compaction $observedContext/$observedCompaction at startup without borrowing a former generation",
    async ({ observedContext, observedCompaction }) => {
      const harness = await createHarness({ startReactor: false });
      const threadId = ThreadId.make("thread-1");
      const turnId = asTurnId("synthetic-context-startup-root");
      const oldId = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000021");
      const newId = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000022");
      const at = "2026-01-01T00:00:01.000Z";
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("context-startup-former-binding"),
          threadId,
          session: {
            threadId,
            status: "running",
            providerName: "codex",
            providerInstanceId: ProviderInstanceId.make("codex"),
            subagentRuntimeId: oldId,
            codexContextWindowOverride: 500_000,
            codexAutoCompactTokenLimit: 500_000,
            runtimeMode: "full-access",
            activeTurnId: turnId,
            lastError: null,
            updatedAt: at,
          },
          createdAt: at,
        }),
      );
      harness.runtimeSessions.push({
        threadId,
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        status: "running",
        subagentRuntimeId: newId,
        ...(observedContext !== undefined ? { codexContextWindowOverride: observedContext } : {}),
        ...(observedCompaction !== undefined
          ? { codexAutoCompactTokenLimit: observedCompaction }
          : {}),
        runtimeMode: "full-access",
        activeTurnId: turnId,
        createdAt: at,
        updatedAt: at,
      });
      await harness.startReactor();
      await harness.drain();
      const session = (await harness.readThreadDetail(threadId))?.session;
      expect(session?.subagentRuntimeId).toBe(newId);
      if (observedContext === undefined)
        expect(session).not.toHaveProperty("codexContextWindowOverride");
      else expect(session).toHaveProperty("codexContextWindowOverride", observedContext);
      if (observedCompaction === undefined)
        expect(session).not.toHaveProperty("codexAutoCompactTokenLimit");
      else expect(session).toHaveProperty("codexAutoCompactTokenLimit", observedCompaction);
      expect(harness.startSession).not.toHaveBeenCalled();
      expect(harness.stopSession).not.toHaveBeenCalled();
      expect(harness.interruptTurn).not.toHaveBeenCalled();
      expect(harness.sendTurn).not.toHaveBeenCalled();
    },
  );

  it.each([undefined, null, 472_000, 800_000])(
    "reconciles complete same-generation compaction proof %s at startup without opening or interrupting work",
    async (observedCompaction) => {
      const harness = await createHarness({ startReactor: false });
      const threadId = ThreadId.make("thread-1");
      const turnId = asTurnId("synthetic-compaction-startup-root");
      const runtimeId = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000024");
      const at = "2026-01-01T00:00:01.000Z";
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.meta.update",
          commandId: CommandId.make("compaction-startup-saved-intent"),
          threadId,
          codexContextWindowOverride: 900_000,
        }),
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("compaction-startup-former-proof"),
          threadId,
          session: {
            threadId,
            status: "running",
            providerName: "codex",
            providerInstanceId: ProviderInstanceId.make("codex"),
            subagentRuntimeId: runtimeId,
            codexContextWindowOverride: 800_000,
            codexAutoCompactTokenLimit: 800_000,
            runtimeMode: "full-access",
            activeTurnId: turnId,
            lastError: null,
            updatedAt: at,
          },
          createdAt: at,
        }),
      );
      const observedSession: ProviderSession = {
        threadId,
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        status: "running",
        subagentRuntimeId: runtimeId,
        codexContextWindowOverride: 800_000,
        ...(observedCompaction !== undefined
          ? { codexAutoCompactTokenLimit: observedCompaction }
          : {}),
        runtimeMode: "full-access",
        activeTurnId: turnId,
        createdAt: at,
        updatedAt: at,
      };
      harness.runtimeSessions.push(observedSession);
      await harness.startReactor();
      await harness.drain();
      const detail = await harness.readThreadDetail(threadId);
      expect(detail?.codexContextWindowOverride).toBe(900_000);
      expect(detail?.session).toMatchObject({
        subagentRuntimeId: runtimeId,
        codexContextWindowOverride: 800_000,
        status: "running",
        activeTurnId: turnId,
      });
      if (observedCompaction === undefined)
        expect(detail?.session).not.toHaveProperty("codexAutoCompactTokenLimit");
      else expect(detail?.session?.codexAutoCompactTokenLimit).toBe(observedCompaction);
      expect(harness.runtimeSessions[0]).toBe(observedSession);
      expect(harness.startSession).not.toHaveBeenCalled();
      expect(harness.stopSession).not.toHaveBeenCalled();
      expect(harness.interruptTurn).not.toHaveBeenCalled();
      expect(harness.sendTurn).not.toHaveBeenCalled();
    },
  );

  it("closes a projected running turn on startup when its provider session is gone", async () => {
    const harness = await createHarness({ startReactor: false });
    const threadId = ThreadId.make("thread-1");
    const turnId = asTurnId("turn-orphaned-by-restart");
    const startedAt = "2026-01-01T00:00:01.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-running-before-restart"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "full-access",
          activeTurnId: turnId,
          lastError: null,
          updatedAt: startedAt,
        },
        createdAt: startedAt,
      }),
    );

    await harness.startReactor();

    await waitFor(async () => {
      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === threadId);
      return (
        thread?.session?.status === "interrupted" &&
        thread.session.activeTurnId === null &&
        thread.latestTurn?.state === "interrupted" &&
        thread.latestTurn.completedAt !== null
      );
    });
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === threadId);
    expect(thread?.session?.lastError).toContain("provider process ended");
    expect(
      thread?.activities.some(
        (activity) =>
          activity.kind === "runtime.warning" &&
          activity.summary === "Provider turn interrupted by restart",
      ),
    ).toBe(true);
    expect(harness.interruptTurn).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "treats unavailable provider inventory as unknown, not stopped (detached proof=%s)",
    async (live) => {
      const harness = await createHarness({ startReactor: false });
      const threadId = ThreadId.make("thread-1");
      const turnId = asTurnId("unavailable-native-root");
      const at = "2026-01-01T00:00:01.000Z";
      const runtimeId = "00000000-0000-4000-8000-000000000001";
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("unavailable-saved-generation"),
          threadId,
          session: {
            threadId,
            status: "running",
            providerName: "codex",
            providerInstanceId: ProviderInstanceId.make("codex"),
            subagentRuntimeId: runtimeId,
            runtimeMode: "full-access",
            activeTurnId: turnId,
            lastError: null,
            updatedAt: at,
          },
          createdAt: at,
        }),
      );
      if (live)
        harness.durableProviderBindings.push({
          threadId,
          provider: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          status: "running",
          runtimeMode: "full-access",
          resumeCursor: {},
          lastSeenAt: at,
          runtimePayload: {
            subagentRuntimeId: runtimeId,
            activeTurnId: turnId,
            ...liveDurableRuntimeOwnerPayload(),
          },
        });
      harness.listSessions.mockImplementation(() =>
        // The service inventory has no declared typed error channel. Exercise
        // an unavailable transport as a defect, matching its public contract.
        Effect.die(
          new ProviderAdapterRequestError({
            provider: "codex",
            method: "listSessions",
            detail: "Inventory unavailable",
          }),
        ),
      );
      await harness.startReactor();
      const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
      expect(thread?.session).toMatchObject({ status: "running", activeTurnId: turnId });
      expect(thread?.session?.subagentRuntimeId ?? null).toBe(live ? runtimeId : null);
      expect(harness.startSession).not.toHaveBeenCalled();
      expect(harness.interruptTurn).not.toHaveBeenCalled();
      expect(harness.sendTurn).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    "reconciles idle saved context against detached-owner evidence (live=%s)",
    async (live) => {
      const harness = await createHarness({ startReactor: false });
      const threadId = ThreadId.make("thread-1");
      const at = "2026-01-01T00:00:01.000Z";
      const runtimeId = "00000000-0000-4000-8000-000000000001";
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("idle-saved-generation"),
          threadId,
          session: {
            threadId,
            status: "ready",
            providerName: "codex",
            providerInstanceId: ProviderInstanceId.make("codex"),
            subagentRuntimeId: runtimeId,
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: at,
          },
          createdAt: at,
        }),
      );
      if (live)
        harness.durableProviderBindings.push({
          threadId,
          provider: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          status: "running",
          runtimeMode: "full-access",
          resumeCursor: {},
          lastSeenAt: at,
          runtimePayload: { subagentRuntimeId: runtimeId, ...liveDurableRuntimeOwnerPayload() },
        });
      await harness.startReactor();
      const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
      expect(thread?.session?.status).toBe("ready");
      expect(thread?.session?.subagentRuntimeId ?? null).toBe(live ? runtimeId : null);
      expect(harness.startSession).not.toHaveBeenCalled();
      expect(harness.interruptTurn).not.toHaveBeenCalled();
    },
  );

  it("adopts a surviving native context on backend restart without starting provider work", async () => {
    const harness = await createHarness({ startReactor: false });
    const threadId = ThreadId.make("thread-1");
    const turnId = asTurnId("surviving-native-root");
    const at = "2026-01-01T00:00:01.000Z";
    const runtimeId = "00000000-0000-4000-8000-000000000001";
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("seed-legacy-native-context"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "full-access",
          activeTurnId: turnId,
          lastError: null,
          updatedAt: at,
        },
        createdAt: at,
      }),
    );
    harness.runtimeSessions.push({
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      threadId,
      subagentRuntimeId: runtimeId,
      status: "running",
      runtimeMode: "full-access",
      activeTurnId: turnId,
      createdAt: at,
      updatedAt: at,
    });
    await harness.startReactor();
    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    expect(thread?.session).toMatchObject({
      status: "running",
      activeTurnId: turnId,
      subagentRuntimeId: runtimeId,
    });
    expect(harness.startSession).not.toHaveBeenCalled();
    expect(harness.interruptTurn).not.toHaveBeenCalled();
  });

  it("preserves a running turn owned by a detached provider's durable binding", async () => {
    const harness = await createHarness({ startReactor: false });
    const threadId = ThreadId.make("thread-1");
    const turnId = asTurnId("turn-owned-by-detached-daemon");
    const startedAt = "2026-01-01T00:00:01.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-running-detached-provider"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "full-access",
          activeTurnId: turnId,
          lastError: null,
          updatedAt: startedAt,
        },
        createdAt: startedAt,
      }),
    );
    harness.durableProviderBindings.push({
      threadId,
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      status: "running",
      runtimeMode: "full-access",
      runtimePayload: { activeTurnId: turnId, ...liveDurableRuntimeOwnerPayload() },
      resumeCursor: { opaque: "resume-detached-codex" },
      lastSeenAt: startedAt,
    });

    await harness.startReactor();

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === threadId);
    expect(thread?.session?.status).toBe("running");
    expect(thread?.session?.activeTurnId).toBe(turnId);
    expect(thread?.latestTurn?.state).toBe("running");
    expect(
      thread?.activities.some(
        (activity) => activity.summary === "Provider turn interrupted by restart",
      ),
    ).toBe(false);
    expect(harness.interruptTurn).not.toHaveBeenCalled();
  });

  it("rejects a stale durable running binding as provider liveness", async () => {
    const harness = await createHarness({ startReactor: false });
    const threadId = ThreadId.make("thread-1");
    const turnId = asTurnId("turn-owned-by-stale-provider-process");
    const startedAt = "2026-01-01T00:00:01.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-running-stale-provider"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "full-access",
          activeTurnId: turnId,
          lastError: null,
          updatedAt: startedAt,
        },
        createdAt: startedAt,
      }),
    );
    harness.durableProviderBindings.push({
      threadId,
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      status: "running",
      runtimeMode: "full-access",
      runtimePayload: {
        activeTurnId: turnId,
        runtimeOwnerId: "00000000-0000-4000-8000-000000000002",
        runtimeOwnerPid: process.pid,
        runtimeOwnerStartedAt: startedAt,
        runtimeOwnerHeartbeatAt: startedAt,
      },
      resumeCursor: { opaque: "resume-stale-codex" },
      lastSeenAt: DateTime.formatIso(DateTime.nowUnsafe()),
    });

    await harness.startReactor();

    await waitFor(async () => {
      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === threadId);
      return (
        thread?.session?.status === "interrupted" &&
        thread.session.activeTurnId === null &&
        thread.latestTurn?.state === "interrupted"
      );
    });
    expect(harness.interruptTurn).not.toHaveBeenCalled();
  });

  it("restores a falsely orphaned terminal projection when durable ownership remains live", async () => {
    const harness = await createHarness({ startReactor: false });
    const threadId = ThreadId.make("thread-1");
    const turnId = asTurnId("turn-falsely-closed-by-auxiliary-backend");
    const startedAt = "2026-01-01T00:00:01.000Z";
    const falselyInterruptedAt = "2026-01-01T00:00:02.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-running-before-false-orphan-repair"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "full-access",
          activeTurnId: turnId,
          lastError: null,
          updatedAt: startedAt,
        },
        createdAt: startedAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("server:test:false-orphan-session-terminal"),
        threadId,
        session: {
          threadId,
          status: "interrupted",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: "Incorrect orphan repair",
          updatedAt: falselyInterruptedAt,
        },
        createdAt: falselyInterruptedAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make("server:test:false-orphan-marker"),
        threadId,
        activity: {
          id: EventId.make("activity-false-orphan-marker"),
          tone: "error",
          kind: "runtime.warning",
          summary: "Provider turn interrupted by restart",
          payload: {
            message: "Provider turn interrupted by restart",
            detail: "Incorrect orphan repair",
            recovery: "orphaned-active-turn",
          },
          turnId,
          createdAt: falselyInterruptedAt,
        },
        createdAt: falselyInterruptedAt,
      }),
    );
    harness.durableProviderBindings.push({
      threadId,
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      status: "running",
      runtimeMode: "full-access",
      runtimePayload: { activeTurnId: turnId, ...liveDurableRuntimeOwnerPayload() },
      resumeCursor: { opaque: "resume-still-live" },
      lastSeenAt: falselyInterruptedAt,
    });

    await harness.startReactor();

    await waitFor(async () => {
      const readModel = await harness.readModel();
      const candidate = readModel.threads.find((entry) => entry.id === threadId);
      return (
        candidate?.session?.status === "running" &&
        candidate.session.activeTurnId === turnId &&
        candidate.latestTurn?.state === "running"
      );
    });
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === threadId);
    expect(thread?.session?.lastError).toBeNull();
    expect(thread?.latestTurn?.completedAt).toBeNull();
    expect(
      thread?.activities.some(
        (activity) =>
          activity.summary === "Live provider turn restored after restart reconciliation",
      ),
    ).toBe(true);
    expect(harness.interruptTurn).not.toHaveBeenCalled();
  });

  it("retries a durable Stop on startup when the provider still owns the same turn", async () => {
    const harness = await createHarness({ startReactor: false });
    const threadId = ThreadId.make("thread-1");
    const turnId = asTurnId("turn-stop-survived-backend-restart");
    const startedAt = "2026-01-01T00:00:01.000Z";
    const interruptedAt = "2026-01-01T00:00:02.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-running-before-stop"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "grok",
          providerInstanceId: ProviderInstanceId.make("grok"),
          runtimeMode: "full-access",
          activeTurnId: turnId,
          lastError: null,
          updatedAt: startedAt,
        },
        createdAt: startedAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.interrupt",
        commandId: CommandId.make("cmd-stop-before-backend-restart"),
        threadId,
        turnId,
        createdAt: interruptedAt,
      }),
    );
    harness.runtimeSessions.push({
      provider: ProviderDriverKind.make("grok"),
      providerInstanceId: ProviderInstanceId.make("grok"),
      status: "running",
      runtimeMode: "full-access",
      threadId,
      activeTurnId: turnId,
      resumeCursor: { opaque: "resume-live-grok" },
      createdAt: startedAt,
      updatedAt: interruptedAt,
    });

    await harness.startReactor();
    await waitFor(() => harness.interruptTurn.mock.calls.length === 1);

    expect(harness.interruptTurn.mock.calls[0]?.[0]).toEqual({ threadId, turnId });
    await waitFor(async () => {
      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === threadId);
      return Boolean(
        thread?.activities.some(
          (activity) => activity.summary === "Provider turn interrupt restored after restart",
        ),
      );
    });
  });

  it("reacts to thread.turn.start by ensuring session and sending provider turn", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-1"),
          role: "user",
          text: "hello reactor",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      input: "hello reactor",
    });
    expect(harness.startSession.mock.calls[0]?.[0]).toEqual(ThreadId.make("thread-1"));
    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      cwd: "/tmp/provider-project",
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5-codex",
      },
      runtimeMode: "full-access",
    });

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.session?.threadId).toBe("thread-1");
    expect(thread?.session?.runtimeMode).toBe("full-access");
  });

  it.each(["local", "daemon"] as const)(
    "reports a %s process startup failure without inventing native exit or recovery",
    async (transport) => {
      const harness = await createHarness();
      const threadId = ThreadId.make("thread-1");
      const detail = "Synthetic process startup failure at /private/synthetic-provider-path";
      const processError = new ProviderAdapterProcessError({
        provider: "codex",
        threadId,
        detail,
      });
      const error =
        transport === "local"
          ? processError
          : toRemoteRequestError(
              "startSession",
              new ProviderDaemonRpcResponseError(
                "ProviderAdapterProcessError",
                `${processError.message}\n    at /private/synthetic-daemon-stack:1:1`,
              ),
            );
      const failedOpening = Effect.runSync(Deferred.make<boolean>());
      // Observe the exact fake opening's failure before checking projection;
      // mock invocation alone does not establish that the worker completed it.
      harness.startSession.mockImplementationOnce(() =>
        Effect.fail(error).pipe(
          Effect.onExit((exit) => Deferred.succeed(failedOpening, Exit.isFailure(exit))),
        ),
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("startup-error-category"),
          threadId,
          message: {
            messageId: asMessageId("startup-error-category-message"),
            role: "user",
            text: "Synthetic startup request",
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "full-access",
          createdAt: "2026-01-01T00:00:00.000Z",
        }),
      );
      expect(await harness.awaitOwnedObserver(Deferred.await(failedOpening))).toBe(true);
      await waitFor(async () =>
        Boolean(
          (await harness.readThreadDetail(threadId))?.activities.some(
            (activity) => activity.kind === "provider.turn.start.failed",
          ),
        ),
      );
      await harness.drain();
      const thread = await harness.readThreadDetail(threadId);
      const expectedDetail =
        "Provider runtime request failed. Check the selected provider account, model access, and local CLI install.";
      const payload = thread?.activities.find(
        (activity) => activity.kind === "provider.turn.start.failed",
      )?.payload;
      expect(payload).toMatchObject({
        detail: expectedDetail,
        messageId: "startup-error-category-message",
      });
      expect(payload).not.toHaveProperty("startupFailureCategory");
      expect(encodeJsonString(payload)).not.toContain("/private/");
      expect(thread?.session?.lastError).toBe(expectedDetail);
      expect(harness.startSession).toHaveBeenCalledTimes(1);
      expect(harness.sendTurn).not.toHaveBeenCalled();
      expect(harness.stopSession).not.toHaveBeenCalled();
      expect(harness.interruptTurn).not.toHaveBeenCalled();
    },
  );

  it.each(["local", "daemon"] as const)(
    "propagates typed temp-storage-full startupFailureCategory over %s transport",
    async (transport) => {
      const harness = await createHarness();
      const threadId = ThreadId.make("thread-1");
      const processError = new ProviderAdapterProcessError({
        provider: "codex",
        threadId,
        detail: "The server temporary directory is full or over its disk quota.",
        startupFailureCategory: "temp-storage-full",
      });
      const error =
        transport === "local"
          ? processError
          : toRemoteRequestError(
              "startSession",
              new ProviderDaemonRpcResponseError(
                "ProviderAdapterProcessError",
                `${processError.message}\n    at /private/synthetic-daemon-stack:1:1`,
                undefined,
                undefined,
                "temp-storage-full",
              ),
            );
      const failedOpening = Effect.runSync(Deferred.make<boolean>());
      harness.startSession.mockImplementationOnce(() =>
        Effect.fail(error).pipe(
          Effect.onExit((exit) => Deferred.succeed(failedOpening, Exit.isFailure(exit))),
        ),
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("startup-temp-storage-full"),
          threadId,
          message: {
            messageId: asMessageId("startup-temp-storage-full-message"),
            role: "user",
            text: "Synthetic startup request",
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "full-access",
          createdAt: "2026-01-01T00:00:00.000Z",
        }),
      );
      expect(await harness.awaitOwnedObserver(Deferred.await(failedOpening))).toBe(true);
      await waitFor(async () =>
        Boolean(
          (await harness.readThreadDetail(threadId))?.activities.some(
            (activity) => activity.kind === "provider.turn.start.failed",
          ),
        ),
      );
      await harness.drain();
      const thread = await harness.readThreadDetail(threadId);
      const expectedDetail =
        "Server temporary storage (/tmp) is full or over quota. Free space and retry.";
      const payload = thread?.activities.find(
        (activity) => activity.kind === "provider.turn.start.failed",
      )?.payload;
      expect(payload).toMatchObject({
        detail: expectedDetail,
        messageId: "startup-temp-storage-full-message",
        startupFailureCategory: "temp-storage-full",
      });
      expect(encodeJsonString(payload)).not.toContain("/private/");
      expect(thread?.session?.lastError).toBe(expectedDetail);
    },
  );

  it.each(["local", "daemon"] as const)(
    "propagates typed image-attachment-too-large startupFailureCategory from validation error over %s transport",
    async (transport) => {
      const harness = await createHarness();
      const threadId = ThreadId.make("thread-1");
      const validationError = new ProviderAdapterValidationError({
        provider: "gemini",
        operation: "sendTurn",
        issue: "Private validation prose /private/path/secret.png",
        startupFailureCategory: "image-attachment-too-large",
      });
      const error =
        transport === "local"
          ? validationError
          : toRemoteRequestError(
              "sendTurn",
              new ProviderDaemonRpcResponseError(
                "ProviderAdapterValidationError",
                `${validationError.message}\n    at /private/synthetic-daemon-stack:1:1`,
                undefined,
                undefined,
                "image-attachment-too-large",
              ),
            );
      const failedSend = Effect.runSync(Deferred.make<boolean>());
      harness.sendTurn.mockImplementationOnce(() =>
        Effect.fail(error).pipe(
          Effect.onExit((exit) => Deferred.succeed(failedSend, Exit.isFailure(exit))),
        ),
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("startup-image-too-large"),
          threadId,
          message: {
            messageId: asMessageId("startup-image-too-large-message"),
            role: "user",
            text: "Synthetic oversized image request",
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "full-access",
          createdAt: "2026-01-01T00:00:00.000Z",
        }),
      );
      expect(await harness.awaitOwnedObserver(Deferred.await(failedSend))).toBe(true);
      await waitFor(async () =>
        Boolean(
          (await harness.readThreadDetail(threadId))?.activities.some(
            (activity) => activity.kind === "provider.turn.start.failed",
          ),
        ),
      );
      await harness.drain();
      const thread = await harness.readThreadDetail(threadId);
      const expectedDetail =
        "An attached image exceeds this provider's size limit. Remove or shrink it and try again.";
      const payload = thread?.activities.find(
        (activity) => activity.kind === "provider.turn.start.failed",
      )?.payload;
      expect(payload).toMatchObject({
        detail: expectedDetail,
        messageId: "startup-image-too-large-message",
        startupFailureCategory: "image-attachment-too-large",
      });
      expect(encodeJsonString(payload)).not.toContain("/private/");
      expect(thread?.session?.lastError).toBe(expectedDetail);
    },
  );

  it.each(["codex", "claudeAgent", "grok"] as const)(
    "uses native instructions for Codex/Claude and preserves %s input policy",
    async (provider) => {
      const harness = await createHarness({
        threadModelSelection: {
          instanceId: ProviderInstanceId.make(provider),
          model:
            provider === "codex"
              ? "gpt-5-codex"
              : provider === "claudeAgent"
                ? "claude-sonnet-4"
                : "grok-code-fast-1",
        },
      });
      const now = "2026-01-01T00:00:00.000Z";
      const attachments = [
        {
          type: "image" as const,
          id: "attachment-1",
          name: "screenshot.png",
          mimeType: "image/png",
          sizeBytes: 128,
        },
      ] as unknown as ChatAttachment[];
      fs.mkdirSync(path.dirname(harness.systemPromptPath), { recursive: true });
      fs.writeFileSync(harness.systemPromptPath, "  Follow the repository rules.  \n", "utf8");

      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-turn-start-system-prompt"),
          threadId: ThreadId.make("thread-1"),
          message: {
            messageId: asMessageId("user-message-system-prompt"),
            role: "user",
            text: "implement the feature",
            attachments,
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "full-access",
          createdAt: now,
        }),
      );

      await waitFor(() => harness.sendTurn.mock.calls.length === 1);
      expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
        threadId: ThreadId.make("thread-1"),
        input:
          provider !== "grok"
            ? "implement the feature"
            : "System prompt:\nFollow the repository rules.\n\nUser request:\nimplement the feature",
        attachments,
      });

      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      expect(
        thread?.messages.find((message) => message.id === "user-message-system-prompt"),
      ).toEqual(
        expect.objectContaining({
          role: "user",
          text: "implement the feature",
        }),
      );
    },
  );

  it("preserves raw explicit Axiom commands and injects custom instructions on the first ordinary prompt", async () => {
    const harness = await createHarness({
      distinctNativeTurns: true,
      threadModelSelection: { instanceId: ProviderInstanceId.make("axiom"), model: "native-model" },
    });
    fs.mkdirSync(path.dirname(harness.systemPromptPath), { recursive: true });
    fs.writeFileSync(harness.systemPromptPath, "Follow the repository rules.", "utf8");
    const commandMessageId = asMessageId("selected-axiom-help");
    const selectedTurn = harness.observeNextProviderTurn(commandMessageId, { opening: true });
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("selected-axiom-help"),
        threadId: ThreadId.make("thread-1"),
        message: { messageId: commandMessageId, role: "user", text: "/help", attachments: [] },
        axiomCommand: { name: "help" },
        runtimeMode: "full-access",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      input: "/help",
      axiomCommand: { name: "help" },
    });
    await harness.markThreadReady(undefined, undefined, selectedTurn);
    const messageId = asMessageId("first-axiom-model-message");
    const normalTurn = harness.observeNextProviderTurn(messageId);
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("first-axiom-model-message"),
        threadId: ThreadId.make("thread-1"),
        message: { messageId, role: "user", text: "Implement the feature.", attachments: [] },
        runtimeMode: "full-access",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );
    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    await normalTurn.waitForRunning();
    expect(harness.sendTurn.mock.calls[1]?.[0]).toMatchObject({
      input:
        "System prompt:\nFollow the repository rules.\n\nUser request:\nImplement the feature.",
    });
    expect(harness.sendTurn.mock.calls[1]?.[0]).not.toHaveProperty("axiomCommand");
  });

  it("does not prepend a blank system prompt or apply the prompt to later provider turns", async () => {
    const harness = await createHarness({ distinctNativeTurns: true });
    const now = "2026-01-01T00:00:00.000Z";
    fs.mkdirSync(path.dirname(harness.systemPromptPath), { recursive: true });
    fs.writeFileSync(harness.systemPromptPath, " \n\t\n", "utf8");
    const firstTurn = harness.observeNextProviderTurn(
      asMessageId("user-message-blank-system-prompt"),
      { opening: true },
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-blank-system-prompt"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-blank-system-prompt"),
          role: "user",
          text: "first message",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      input: "first message",
    });

    await harness.markThreadReady(undefined, undefined, firstTurn);
    fs.writeFileSync(harness.systemPromptPath, "Now active", "utf8");
    const secondTurn = harness.observeNextProviderTurn(
      asMessageId("user-message-system-prompt-follow-up"),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-system-prompt-follow-up"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-system-prompt-follow-up"),
          role: "user",
          text: "second message",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: "2026-01-01T00:01:00.000Z",
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    await secondTurn.waitForRunning();
    expect(harness.sendTurn.mock.calls[1]?.[0]).toMatchObject({
      input: "second message",
    });
  });

  it("routes turn starts through live steer when the Codex runtime still owns an active turn", async () => {
    const harness = await createHarness({ liveSteer: "supported" });
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = ThreadId.make("thread-1");
    const runtimeActiveTurnId = asTurnId("runtime-active-turn");
    fs.mkdirSync(path.dirname(harness.systemPromptPath), { recursive: true });
    fs.writeFileSync(harness.systemPromptPath, "Do not inject into steers.", "utf8");
    harness.steerTurn.mockImplementationOnce((input) =>
      Effect.succeed({
        threadId: input.threadId,
        turnId: input.expectedTurnId,
      }),
    );
    harness.runtimeSessions.push({
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      status: "running",
      runtimeMode: "full-access",
      threadId,
      activeTurnId: runtimeActiveTurnId,
      resumeCursor: { opaque: "resume-runtime-active" },
      createdAt: now,
      updatedAt: now,
    });

    const startReceipt = await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-routed-to-steer"),
        threadId,
        message: {
          messageId: asMessageId("user-message-routed-to-steer"),
          role: "user",
          text: "this should steer the active turn",
          attachments: [],
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.5",
          options: [{ id: "reasoningEffort", value: "xhigh" }],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.steerTurn.mock.calls.length === 1);
    expect(harness.startSession.mock.calls.length).toBe(0);
    expect(harness.sendTurn.mock.calls.length).toBe(0);
    expect(harness.steerTurn.mock.calls[0]?.[0]).toEqual({
      threadId,
      expectedTurnId: runtimeActiveTurnId,
      messageId: asMessageId("user-message-routed-to-steer"),
      intentSequence: startReceipt.sequence,
      input: "this should steer the active turn",
    });

    await waitFor(async () => {
      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === threadId);
      return (
        thread?.session?.status === "running" &&
        thread.session.activeTurnId === runtimeActiveTurnId &&
        thread.activities.some(
          (activity) =>
            activity.kind === "runtime.warning" &&
            activity.summary === "Turn start routed to active steer",
        )
      );
    });
    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    expect(thread?.latestTurn).toMatchObject({
      turnId: runtimeActiveTurnId,
      state: "running",
    });
    expect(thread?.messages.some((message) => message.id === "user-message-routed-to-steer")).toBe(
      true,
    );
  });

  it("marks the turn running from sendTurn success when the provider omits turn.started", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-without-provider-started"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-without-provider-started"),
          role: "user",
          text: "hello without provider turn started event",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await waitFor(async () => {
      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      return (
        thread?.session?.status === "running" &&
        thread.session.activeTurnId === asTurnId("turn-1") &&
        thread.latestTurn?.turnId === asTurnId("turn-1") &&
        thread.latestTurn.state === "running"
      );
    });

    expect(harness.sendTurn).toHaveBeenCalledTimes(1);
  });

  describe("visible-context copies", () => {
    const source = ThreadId.make("thread-1");
    const target = ThreadId.make("recovery-copy");
    let sendSequence = 0;
    beforeEach(() => {
      sendSequence = 0;
    });
    async function copy(harness: Awaited<ReturnType<typeof createHarness>>) {
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.duplicate",
          commandId: CommandId.make("duplicate-for-recovery"),
          sourceThreadId: source,
          targetThreadId: target,
          title: "Recovered context",
          createdAt: "2026-01-01T00:00:02.000Z",
        }),
      );
      await harness.drain();
    }
    async function send(
      harness: Awaited<ReturnType<typeof createHarness>>,
      id: string,
      threadId = source,
      text = id,
    ) {
      const callsBefore = harness.sendTurn.mock.calls.length;
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(`copy-send-${id}`),
          threadId,
          message: { messageId: asMessageId(id), role: "user", text, attachments: [] },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "full-access",
          createdAt: DateTime.formatIso(
            DateTime.makeUnsafe(Date.parse("2026-01-01T00:00:03.000Z") + ++sendSequence * 1000),
          ),
        }),
      );
      await waitFor(async () => {
        const thread = await harness.readThreadDetail(threadId);
        return (
          harness.sendTurn.mock.calls.length > callsBefore &&
          (thread?.session?.status === "running" || Boolean(thread?.session?.lastError))
        );
      });
      await harness.drain();
    }
    const pending = (harness: Awaited<ReturnType<typeof createHarness>>) =>
      Effect.runPromise(
        harness.sql<{
          pending: number;
        }>`SELECT pending FROM projection_thread_context_bootstraps WHERE thread_id = ${target}`,
      );

    it("retains copied context when an explicit Axiom command cannot deliver it", async () => {
      const harness = await createHarness({
        threadModelSelection: {
          instanceId: ProviderInstanceId.make("axiom"),
          model: "native-model",
        },
      });
      await copy(harness);
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("copy-axiom-command"),
          threadId: target,
          message: {
            messageId: asMessageId("copy-axiom-help"),
            role: "user",
            text: "/help",
            attachments: [],
          },
          axiomCommand: { name: "help" },
          runtimeMode: "full-access",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          createdAt: "2026-01-01T00:00:03.000Z",
        }),
      );
      await waitFor(
        async () =>
          (await harness.readThreadDetail(target))?.activities.some(
            (entry) => entry.kind === "provider.turn.start.failed",
          ) === true,
      );
      await harness.drain();
      expect(await pending(harness)).toEqual([{ pending: 1 }]);
      expect(harness.startSession).not.toHaveBeenCalled();
      expect(harness.sendTurn).not.toHaveBeenCalled();
    });

    it.each(["codex", "claudeAgent", "grok"])(
      "bootstraps bounded visible context once for %s, only after the owner sends",
      async (provider) => {
        const harness = await createHarness({
          threadModelSelection: {
            instanceId: ProviderInstanceId.make(provider),
            model: "test-model",
          },
        });
        await send(harness, "old-user", source, `old visible context ${"x".repeat(45_000)}`);
        await harness.markThreadReady(source);
        harness.sendTurn.mockClear();
        await copy(harness);
        expect(harness.sendTurn).not.toHaveBeenCalled();
        expect(await pending(harness)).toEqual([{ pending: 1 }]);
        expect((await harness.readThreadDetail(target))?.session).toBeNull();
        await send(harness, "owner-next-request", target);
        expect(harness.sendTurn).toHaveBeenCalledTimes(1);
        const input = harness.sendTurn.mock.calls[0]?.[0].input;
        expect(input).toContain("Prior Cafe-visible chat transcript:");
        expect(input).toContain("old visible context");
        expect(input).toContain("[message truncated]");
        expect(input).toContain("Current user request:\nowner-next-request");
        expect(input!.length).toBeLessThan(41_000);
        expect(await pending(harness)).toEqual([{ pending: 0 }]);
        await harness.markThreadReady(target);
        harness.sendTurn.mockImplementationOnce((input) =>
          Effect.succeed({ threadId: input.threadId, turnId: asTurnId("copy-second-native-turn") }),
        );
        await send(harness, "ordinary-followup", target);
        expect(harness.sendTurn.mock.calls[1]?.[0].input).toBe("ordinary-followup");
      },
    );

    it("consumes accepted copied context when completion precedes the start ACK without reopening the turn", async () => {
      const harness = await createHarness();
      await send(harness, "source-visible-history", source, "Keep this visible prior context.");
      await harness.markThreadReady(source, "2026-01-01T00:00:02.000Z");
      await copy(harness);
      harness.sendTurn.mockClear();

      const nativeTurnId = asTurnId("copy-completed-before-ack");
      const completedAt = "2026-01-01T00:00:05.000Z";
      const releaseAck = Effect.runSync(Deferred.make<void>());
      harness.sendTurn.mockImplementationOnce((input) =>
        Deferred.await(releaseAck).pipe(
          Effect.as({ threadId: input.threadId, turnId: nativeTurnId }),
        ),
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("copy-terminal-first-send"),
          threadId: target,
          message: {
            messageId: asMessageId("copy-terminal-first-message"),
            role: "user",
            text: "Use the copied context.",
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "full-access",
          createdAt: "2026-01-01T00:00:04.000Z",
        }),
      );
      await waitFor(() => harness.sendTurn.mock.calls.length === 1);
      expect(harness.sendTurn.mock.calls[0]?.[0].input).toContain(
        "Keep this visible prior context.",
      );

      // The checkpoint is authoritative terminal evidence even when the native
      // start notification was omitted. Keep the transport ACK held until that
      // terminal projection commits; no synthetic running transition may consume
      // the copy before the acceptance path under test executes.
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.diff.complete",
          commandId: CommandId.make("copy-terminal-before-ack"),
          threadId: target,
          turnId: nativeTurnId,
          checkpointRef: CheckpointRef.make("refs/t3/checkpoints/copy/turn/1"),
          checkpointTurnCount: 1,
          status: "ready",
          files: [],
          completedAt,
          createdAt: completedAt,
        }),
      );
      await harness.markThreadReady(target, completedAt);
      const beforeAck = await harness.readThreadDetail(target);
      expect(beforeAck?.latestTurn).toMatchObject({
        turnId: nativeTurnId,
        state: "completed",
        completedAt,
      });
      expect(await pending(harness)).toEqual([{ pending: 1 }]);
      expect(
        beforeAck?.activities.filter(
          (entry) => entry.kind === "provider.context.bootstrap.accepted",
        ),
      ).toEqual([]);

      await Effect.runPromise(Deferred.succeed(releaseAck, undefined));
      await waitFor(async () => (await pending(harness))[0]?.pending === 0);
      await harness.drain();
      const afterAck = await harness.readThreadDetail(target);
      expect(afterAck?.latestTurn).toEqual(beforeAck?.latestTurn);
      expect(afterAck?.session?.status).toBe("ready");
      expect(afterAck?.session?.activeTurnId).toBeNull();
      expect(
        afterAck?.activities.filter(
          (entry) => entry.kind === "provider.context.bootstrap.accepted",
        ),
      ).toEqual([expect.objectContaining({ turnId: nativeTurnId, payload: { version: 1 } })]);
      expect(harness.sendTurn).toHaveBeenCalledTimes(1);

      harness.sendTurn.mockImplementationOnce((input) =>
        Effect.succeed({ threadId: input.threadId, turnId: asTurnId("copy-after-terminal-ack") }),
      );
      // The next explicit request is later than the completed first turn and
      // must use ordinary continuation, not send the historical transcript twice.
      sendSequence = 3;
      await send(harness, "ordinary-after-terminal-ack", target);
      expect(harness.sendTurn.mock.calls[1]?.[0].input).toBe("ordinary-after-terminal-ack");
      expect(harness.sendTurn).toHaveBeenCalledTimes(2);
      expect(await pending(harness)).toEqual([{ pending: 0 }]);
    });

    it("binds bootstrap admission to its projection and rejects retired-chat writes", async () => {
      const harness = await createHarness();
      await copy(harness);
      await Effect.runPromise(
        harness.sql`INSERT INTO projection_thread_context_bootstraps (thread_id, pending) VALUES (${source}, 0)`,
      );
      expect(
        await Effect.runPromise(
          Effect.exit(
            harness.sql`INSERT INTO projection_thread_context_bootstraps (thread_id, pending) VALUES ('missing-chat', 1)`,
          ),
        ),
      ).toMatchObject({ _tag: "Failure" });
      await Effect.runPromise(
        harness.sql`INSERT INTO hard_deleted_threads (thread_id, deleted_at) VALUES (${target}, '2026-01-01T00:00:05.000Z')`,
      );
      expect(
        await Effect.runPromise(
          Effect.exit(
            harness.sql`UPDATE projection_thread_context_bootstraps SET pending = 0 WHERE thread_id = ${target}`,
          ),
        ),
      ).toMatchObject({ _tag: "Failure" });
      await Effect.runPromise(
        harness.sql`DELETE FROM projection_threads WHERE thread_id = ${target}`,
      );
      expect(await pending(harness)).toEqual([]);
      expect(
        await Effect.runPromise(
          Effect.exit(
            harness.sql`INSERT INTO projection_thread_context_bootstraps (thread_id, pending) VALUES (${target}, 1)`,
          ),
        ),
      ).toMatchObject({ _tag: "Failure" });
      expect(
        await Effect.runPromise(harness.sql`SELECT * FROM projection_thread_context_bootstraps`),
      ).toEqual([{ thread_id: source, pending: 0 }]);
    });

    it("refuses goal and compaction until visible context has been delivered", async () => {
      const harness = await createHarness({
        manualCompaction: "supported",
        threadGoals: "supported",
      });
      await copy(harness);
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("copy-idle-metadata"),
          threadId: target,
          session: {
            threadId: target,
            status: "ready",
            providerName: "codex",
            providerInstanceId: ProviderInstanceId.make("codex"),
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: "2026-01-01T00:00:03.000Z",
          },
          createdAt: "2026-01-01T00:00:03.000Z",
        }),
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.compact",
          commandId: CommandId.make("copy-compact"),
          threadId: target,
          providerInstanceId: ProviderInstanceId.make("codex"),
          createdAt: "2026-01-01T00:00:04.000Z",
        }),
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.goal.set",
          commandId: CommandId.make("copy-goal"),
          threadId: target,
          objective: "Do not run before context transfer",
          status: "active",
          expectedUpdatedAt: null,
          createdAt: "2026-01-01T00:00:05.000Z",
        }),
      );
      await harness.drain();
      const thread = await harness.readThreadDetail(target);
      expect(thread?.activities.some((entry) => entry.kind === "provider.compaction.failed")).toBe(
        true,
      );
      expect(thread?.activities.some((entry) => entry.kind === "provider.goal.set.failed")).toBe(
        true,
      );
      expect(await pending(harness)).toEqual([{ pending: 1 }]);
      expect(harness.startSession).not.toHaveBeenCalled();
      expect(harness.sendTurn).not.toHaveBeenCalled();
      expect(harness.compactThread).not.toHaveBeenCalled();
      expect(harness.setGoal).not.toHaveBeenCalled();
      expect(harness.clearGoal).not.toHaveBeenCalled();
    });

    it("retains durable bootstrap admission after an unaccepted send and idle native materialization", async () => {
      const harness = await createHarness();
      const startSession = harness.startSession.getMockImplementation()!;
      harness.startSession.mockImplementation((threadId, input) =>
        startSession(threadId, input).pipe(
          Effect.map((session) => {
            // A newly materialized native session cannot predate the turn that
            // requested it. The general harness freezes all starts at midnight,
            // which makes the projection correctly reject this binding as stale.
            const materialized = {
              ...session,
              updatedAt: DateTime.formatIso(DateTime.nowUnsafe()),
            };
            const index = harness.runtimeSessions.findIndex((entry) => entry.threadId === threadId);
            harness.runtimeSessions.splice(index, 1, materialized);
            return materialized;
          }),
        ),
      );
      await send(harness, "previous visible request");
      await harness.markThreadReady(source);
      await copy(harness);
      harness.sendTurn.mockClear();
      harness.sendTurn.mockImplementationOnce(() =>
        Effect.fail(
          new ProviderAdapterRequestError({
            provider: "Codex",
            method: "turn/start",
            detail: "rejected before acceptance",
          }),
        ),
      );
      await send(harness, "failed-first-request", target);
      expect(await pending(harness)).toEqual([{ pending: 1 }]);
      await harness.markThreadReady(target);
      expect(await pending(harness)).toEqual([{ pending: 1 }]);
      await send(harness, "explicit-owner-retry", target);
      expect(harness.sendTurn.mock.calls[1]?.[0].input).toContain("previous visible request");
      expect(harness.sendTurn.mock.calls[1]?.[0].input).toContain(
        "Current user request:\nexplicit-owner-retry",
      );
      expect(await pending(harness)).toEqual([{ pending: 0 }]);
      expect((await harness.readThreadDetail(source))?.messages).toHaveLength(1);
    });
  });

  describe("accepted turn configuration", () => {
    async function startTurn(
      harness: Awaited<ReturnType<typeof createHarness>>,
      suffix: string,
      selection?: ModelSelection,
    ) {
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(`config-start-${suffix}`),
          threadId: ThreadId.make("thread-1"),
          message: {
            messageId: asMessageId(`config-message-${suffix}`),
            role: "user",
            text: "private configuration fixture prompt",
            attachments: [],
          },
          ...(selection !== undefined ? { modelSelection: selection } : {}),
          interactionMode: "default",
          runtimeMode: "full-access",
          createdAt: "2026-01-01T00:00:01.000Z",
        }),
      );
    }

    const configurations = async (harness: Awaited<ReturnType<typeof createHarness>>) =>
      (await harness.readModel()).threads
        .find((thread) => thread.id === "thread-1")
        ?.activities.filter((entry) => entry.kind === "provider.turn.configuration") ?? [];

    it.each(["default", "priority", "ultrafast"])(
      "records native %s routing on the exact accepted turn without an override",
      async (resolvedServiceTier) => {
        const harness = await createHarness();
        harness.sendTurn.mockImplementation((input) =>
          Effect.succeed({
            threadId: input.threadId,
            turnId: asTurnId("native-routing-turn"),
            resolvedServiceTier,
          }),
        );
        await startTurn(
          harness,
          "native-routing",
          createModelSelection(ProviderInstanceId.make("codex"), "gpt-6.1-sol", [
            { id: "reasoningEffort", value: "xhigh" },
          ]),
        );
        await waitFor(async () => (await configurations(harness)).length === 1);
        const rows = await configurations(harness);
        expect(rows[0]).toMatchObject({
          turnId: "native-routing-turn",
          payload: { turnConfiguration: { resolvedServiceTier, effort: "xhigh" } },
        });
        expect(rows[0]?.payload).not.toHaveProperty("turnConfiguration.fastMode");
        expect(rows[0]?.payload).not.toHaveProperty("turnConfiguration.serviceTier");
        expect(harness.sendTurn).toHaveBeenCalledTimes(1);
      },
    );

    it("records every accepted same-account turn with its frozen name/settings", async () => {
      const names = new Map([["codex", "Codex Personal"]]);
      const harness = await createHarness({ providerDisplayNames: names });
      let counter = 0;
      harness.sendTurn.mockImplementation((input) =>
        Effect.succeed({
          threadId: input.threadId,
          turnId: asTurnId(`configuration-turn-${++counter}`),
        }),
      );
      const selection = createModelSelection(ProviderInstanceId.make("codex"), "gpt-6.1-sol", [
        { id: "reasoningEffort", value: "ultra" },
        { id: "fastMode", value: true },
      ]);
      await startTurn(harness, "first", selection);
      await waitFor(async () => (await configurations(harness)).length === 1);
      await harness.markThreadReady();
      names.set("codex", "Renamed Personal");
      await startTurn(
        harness,
        "second",
        createModelSelection(selection.instanceId, selection.model, [
          { id: "reasoningEffort", value: "high" },
          { id: "fastMode", value: false },
        ]),
      );
      await waitFor(async () => (await configurations(harness)).length === 2);
      const rows = await configurations(harness);
      expect(rows[0]).toMatchObject({
        turnId: "configuration-turn-1",
        payload: {
          turnConfiguration: {
            providerDisplayName: "Codex Personal",
            model: "gpt-6.1-sol",
            effort: "ultra",
            fastMode: true,
            settingsSource: "submitted",
            runtimeMode: "full-access",
            interactionMode: "default",
          },
        },
      });
      expect(rows[1]).toMatchObject({
        turnId: "configuration-turn-2",
        payload: {
          turnConfiguration: {
            providerDisplayName: "Renamed Personal",
            effort: "high",
            fastMode: false,
          },
        },
      });
      expect(encodeJsonString(rows)).not.toContain("private configuration fixture prompt");
      expect(harness.sendTurn).toHaveBeenCalledTimes(2);
    });

    it("does not publish configuration for a rejected submission", async () => {
      const harness = await createHarness();
      harness.sendTurn.mockReturnValue(
        Effect.fail(
          new ProviderAdapterRequestError({
            provider: "codex",
            method: "turn/start",
            detail: "Fixture rejected turn",
          }),
        ),
      );
      await startTurn(harness, "rejected");
      await waitFor(
        async () =>
          (await harness.readModel()).threads[0]?.activities.some(
            (entry) => entry.kind === "provider.turn.start.failed",
          ) ?? false,
      );
      expect(await configurations(harness)).toEqual([]);
      expect(harness.sendTurn).toHaveBeenCalledTimes(1);
    });

    it("does not let a pending configuration write hold accepted running/Stop bookkeeping", async () => {
      const reached = Effect.runSync(Deferred.make<void>());
      const release = Effect.runSync(Deferred.make<void>());
      let readRunningBeforeMetadata = async () => false;
      let acceptedBeforeMetadata = false;
      const harness = await createHarness({
        beforeTurnConfigurationDispatch: Effect.promise(() => readRunningBeforeMetadata()).pipe(
          Effect.tap((running) =>
            Effect.sync(() => {
              acceptedBeforeMetadata = running;
            }),
          ),
          Effect.andThen(Deferred.succeed(reached, undefined)),
          Effect.andThen(Deferred.await(release)),
        ),
      });
      readRunningBeforeMetadata = async () =>
        (await harness.readModel()).threads[0]?.session?.status === "running";
      await startTurn(harness, "pending-metadata");
      await Effect.runPromise(Deferred.await(reached).pipe(Effect.timeout("2 seconds")));
      expect(acceptedBeforeMetadata).toBe(true);
      await waitFor(
        async () => (await harness.readModel()).threads[0]?.session?.status === "running",
      );
      expect(await configurations(harness)).toEqual([]);
      expect(harness.sendTurn).toHaveBeenCalledTimes(1);
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.interrupt",
          commandId: CommandId.make("config-stop-pending-metadata"),
          threadId: ThreadId.make("thread-1"),
          turnId: asTurnId("turn-1"),
          createdAt: "2026-01-01T00:00:02.000Z",
        }),
      );
      await waitFor(() => harness.interruptTurn.mock.calls.length === 1);
      await waitFor(
        async () => (await harness.readModel()).threads[0]?.latestTurn?.state === "interrupted",
      );
      await harness.drain();
      const terminalBeforeMetadata = (await harness.readModel()).threads[0]?.latestTurn;
      await Effect.runPromise(Deferred.succeed(release, undefined));
      await waitFor(async () => (await configurations(harness)).length === 1);
      expect((await harness.readModel()).threads[0]?.latestTurn).toEqual(terminalBeforeMetadata);
      expect(harness.sendTurn).toHaveBeenCalledTimes(1);
      expect(harness.interruptTurn).toHaveBeenCalledTimes(1);
    });

    it.each([
      { deliveryKind: "steer" as const },
      {
        clientCorrelationId: buildCodexSteerClientCorrelationId("config-message-steer-correlation"),
      },
    ])(
      "does not backfill settings when an idle-prepared request is routed to existing steering (%j)",
      async (evidence) => {
        const harness = await createHarness();
        harness.sendTurn.mockImplementation((input) =>
          Effect.sync(() => {
            // Simulate the provider becoming active after idle preparation. Its
            // strict correlation receipt still needs matching native liveness;
            // the discriminator covers providers without that correlation API.
            if ("clientCorrelationId" in evidence) {
              const index = harness.runtimeSessions.findIndex(
                (session) => session.threadId === input.threadId,
              );
              const previous = harness.runtimeSessions[index]!;
              harness.runtimeSessions.splice(index, 1, {
                ...previous,
                status: "running",
                activeTurnId: asTurnId("existing-pre-upgrade-turn"),
              });
            }
            return {
              threadId: input.threadId,
              turnId: asTurnId("existing-pre-upgrade-turn"),
              ...evidence,
            };
          }),
        );
        await startTurn(harness, `steer-${"deliveryKind" in evidence ? "kind" : "correlation"}`);
        await waitFor(
          async () =>
            (await harness.readModel()).threads[0]?.session?.activeTurnId ===
            "existing-pre-upgrade-turn",
        );
        await harness.drain();
        expect(await configurations(harness)).toEqual([]);
        expect(harness.sendTurn).toHaveBeenCalledTimes(1);
      },
    );

    it("keeps the original start snapshot when its pending write races a renamed-account steer", async () => {
      const reached = Effect.runSync(Deferred.make<void>());
      const release = Effect.runSync(Deferred.make<void>());
      const names = new Map([["codex", "Original Personal"]]);
      const harness = await createHarness({
        providerDisplayNames: names,
        beforeTurnConfigurationDispatch: Deferred.succeed(reached, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
        ),
      });
      harness.sendTurn.mockImplementationOnce((input) =>
        Effect.succeed({
          threadId: input.threadId,
          turnId: asTurnId("frozen-start-turn"),
          deliveryKind: "start",
        }),
      );
      await startTurn(
        harness,
        "before-racing-steer",
        createModelSelection(ProviderInstanceId.make("codex"), "gpt-6.1-sol", [
          { id: "reasoningEffort", value: "ultra" },
        ]),
      );
      await Effect.runPromise(Deferred.await(reached).pipe(Effect.timeout("2 seconds")));
      await waitFor(
        async () => (await harness.readModel()).threads[0]?.session?.status === "running",
      );
      await harness.markThreadReady();
      names.set("codex", "Renamed Personal");
      harness.sendTurn.mockImplementationOnce((input) =>
        Effect.succeed({
          threadId: input.threadId,
          turnId: asTurnId("frozen-start-turn"),
          deliveryKind: "steer",
        }),
      );
      await startTurn(
        harness,
        "racing-steer",
        createModelSelection(ProviderInstanceId.make("codex"), "gpt-6-astra", [
          { id: "reasoningEffort", value: "low" },
        ]),
      );
      await waitFor(() => harness.sendTurn.mock.calls.length === 2);
      await harness.drain();
      expect(await configurations(harness)).toEqual([]);
      await Effect.runPromise(Deferred.succeed(release, undefined));
      await waitFor(async () => (await configurations(harness)).length === 1);
      expect((await configurations(harness))[0]).toMatchObject({
        turnId: "frozen-start-turn",
        payload: {
          turnConfiguration: {
            providerDisplayName: "Original Personal",
            model: "gpt-6.1-sol",
            effort: "ultra",
          },
        },
      });
      expect(harness.sendTurn).toHaveBeenCalledTimes(2);
    });
  });

  it.each(metadataHelperSelectionCases)(
    "generates a thread title using $name on the first turn",
    async ({ settingsOverride, expected }) => {
      const harness = await createHarness(settingsOverride);
      const now = "2026-01-01T00:00:00.000Z";
      const seededTitle = "Please investigate reconnect failures after restar...";
      harness.generateThreadTitle.mockReturnValue(Effect.succeed({ title: "Generated title" }));

      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.meta.update",
          commandId: CommandId.make("cmd-thread-title-seed"),
          threadId: ThreadId.make("thread-1"),
          title: seededTitle,
        }),
      );

      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-turn-start-title"),
          threadId: ThreadId.make("thread-1"),
          message: {
            messageId: asMessageId("user-message-title"),
            role: "user",
            text: "Please investigate reconnect failures after restarting the session.",
            attachments: [],
          },
          titleSeed: seededTitle,
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "full-access",
          createdAt: now,
        }),
      );

      await waitFor(() => harness.generateThreadTitle.mock.calls.length === 1);
      expect(harness.generateThreadTitle.mock.calls[0]?.[0]).toMatchObject({
        message: "Please investigate reconnect failures after restarting the session.",
      });
      expect(harness.generateThreadTitle.mock.calls[0]?.[0].modelSelection).toEqual(expected);

      await waitFor(async () => {
        const readModel = await harness.readModel();
        return (
          readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"))?.title ===
          "Generated title"
        );
      });
      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      expect(thread?.title).toBe("Generated title");
    },
  );

  it.each(["New chat", "New thread"])(
    "replaces the %s placeholder title with a generated title on the first turn",
    async (placeholderTitle) => {
      const harness = await createHarness();
      harness.generateThreadTitle.mockReturnValue(Effect.succeed({ title: "Generated title" }));

      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.meta.update",
          commandId: CommandId.make("cmd-thread-title-placeholder"),
          threadId: ThreadId.make("thread-1"),
          title: placeholderTitle,
        }),
      );

      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-turn-start-title-placeholder"),
          threadId: ThreadId.make("thread-1"),
          message: {
            messageId: asMessageId("user-message-title-placeholder"),
            role: "user",
            text: "Please investigate reconnect failures after restarting the session.",
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "full-access",
          createdAt: "2026-01-01T00:00:00.000Z",
        }),
      );

      await waitFor(async () => {
        const readModel = await harness.readModel();
        return (
          readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"))?.title ===
          "Generated title"
        );
      });
      expect(harness.generateThreadTitle).toHaveBeenCalledTimes(1);
    },
  );

  it("does not overwrite an existing custom thread title on the first turn", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const seededTitle = "Please investigate reconnect failures after restar...";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-custom"),
        threadId: ThreadId.make("thread-1"),
        title: "Keep this custom title",
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-title-preserve"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-title-preserve"),
          role: "user",
          text: "Please investigate reconnect failures after restarting the session.",
          attachments: [],
        },
        titleSeed: seededTitle,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.generateThreadTitle).not.toHaveBeenCalled();

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.title).toBe("Keep this custom title");
  });

  it("matches the client-seeded title even when the outgoing prompt is reformatted", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const seededTitle = "Fix reconnect spinner on resume";
    harness.generateThreadTitle.mockReturnValue(
      Effect.succeed({
        title: "Reconnect spinner resume bug",
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-formatted-seed"),
        threadId: ThreadId.make("thread-1"),
        title: seededTitle,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-title-formatted"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-title-formatted"),
          role: "user",
          text: "[effort:high]\\n\\nFix reconnect spinner on resume",
          attachments: [],
        },
        titleSeed: seededTitle,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.generateThreadTitle.mock.calls.length === 1);
    await waitFor(async () => {
      const readModel = await harness.readModel();
      return (
        readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"))?.title ===
        "Reconnect spinner resume bug"
      );
    });

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.title).toBe("Reconnect spinner resume bug");
  });

  it("keeps the main turn running when title generation fails without paid retries", async () => {
    const logMessages: unknown[] = [];
    const harness = await createHarness({ logMessages });
    const titleFailureLog = "provider command reactor failed to generate or rename thread title";
    const releaseTitle = Effect.runSync(Deferred.make<void>());
    const titleSettled = Effect.runSync(Deferred.make<void>());
    harness.generateThreadTitle.mockReturnValue(
      Deferred.await(releaseTitle).pipe(
        Effect.andThen(
          Effect.fail(
            new TextGenerationError({
              operation: "generateThreadTitle",
              detail: "controlled title failure",
            }),
          ),
        ),
        Effect.ensuring(Deferred.succeed(titleSettled, undefined)),
      ),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-failed-title-setup"),
        threadId: ThreadId.make("thread-1"),
        title: "New thread",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-failed-title-turn"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("failed-title-message"),
          role: "user",
          text: "Add a safer reconnect backoff.",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    await waitFor(() => harness.generateThreadTitle.mock.calls.length === 1);
    await waitFor(async () => {
      const thread = (await harness.readModel()).threads[0];
      return harness.sendTurn.mock.calls.length === 1 && thread?.session?.status === "running";
    });
    expect(await Effect.runPromise(Deferred.isDone(titleSettled))).toBe(false);

    await Effect.runPromise(Deferred.succeed(releaseTitle, undefined));
    await Effect.runPromise(Deferred.await(titleSettled));
    await waitFor(() => logMessages.includes(titleFailureLog));
    expect(harness.generateThreadTitle).toHaveBeenCalledTimes(1);
    const thread = (await harness.readModel()).threads[0];
    expect(thread?.session?.status).toBe("running");
    expect(thread?.title).toBe("New thread");

    // Failure leaves title eligible, but a later user turn must still
    // respect the first-message admission guard instead of retrying inference.
    await harness.markThreadReady();
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-title-second-turn"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("title-second-message"),
          role: "user",
          text: "Also check the reconnect timeout.",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: "2026-01-01T00:01:00.000Z",
      }),
    );
    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    expect(harness.generateThreadTitle).toHaveBeenCalledTimes(1);
    expect(logMessages.filter((message) => message === titleFailureLog)).toHaveLength(1);
  });

  it("forwards provider model options through session start and turn send", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const scenarios = [
      {
        name: "Codex reasoning and fast mode",
        threadId: ThreadId.make("thread-1"),
        modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.3-codex", [
          { id: "reasoningEffort", value: "high" },
          { id: "fastMode", value: true },
        ]),
      },
      {
        name: "Claude effort",
        threadId: ThreadId.make("thread-options-claude-effort"),
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-sonnet-4-6",
          [{ id: "effort", value: "max" }],
        ),
      },
      {
        name: "Claude fast mode",
        threadId: ThreadId.make("thread-options-claude-fast"),
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-opus-4-6",
          [{ id: "fastMode", value: true }],
        ),
      },
    ] as const;

    for (const [index, scenario] of scenarios.entries()) {
      if (scenario.threadId !== ThreadId.make("thread-1")) {
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`cmd-create-${scenario.threadId}`),
            threadId: scenario.threadId,
            projectId: asProjectId("project-1"),
            title: scenario.name,
            modelSelection: scenario.modelSelection,
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            runtimeMode: "full-access",
            branch: null,
            worktreePath: null,
            createdAt: now,
          }),
        );
      }

      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(`cmd-turn-options-${index}`),
          threadId: scenario.threadId,
          message: {
            messageId: asMessageId(`user-message-options-${index}`),
            role: "user",
            text: scenario.name,
            attachments: [],
          },
          modelSelection: scenario.modelSelection,
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "full-access",
          createdAt: now,
        }),
      );

      await waitFor(() => harness.startSession.mock.calls.length === index + 1);
      await waitFor(() => harness.sendTurn.mock.calls.length === index + 1);
      expect(harness.startSession.mock.calls[index]?.[1], scenario.name).toMatchObject({
        modelSelection: scenario.modelSelection,
      });
      expect(harness.sendTurn.mock.calls[index]?.[0], scenario.name).toMatchObject({
        threadId: scenario.threadId,
        modelSelection: scenario.modelSelection,
      });
    }
  });

  it("opens and sends Codex turns with the current workflow", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-default-workflow"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-default-workflow"),
          role: "user",
          text: "make this change",
          attachments: [],
        },
        interactionMode: "default",
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      interactionMode: "default",
    });
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      interactionMode: "default",
    });
  });

  it("preserves the active session model when in-session model switching is unsupported", async () => {
    const harness = await createHarness({
      sessionModelSwitch: "unsupported",
      distinctNativeTurns: true,
    });
    const now = "2026-01-01T00:00:00.000Z";
    const firstTurn = harness.observeNextProviderTurn(asMessageId("user-message-unsupported-1"), {
      opening: true,
    });

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-unsupported-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-unsupported-1"),
          role: "user",
          text: "first",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await harness.markThreadReady(undefined, undefined, firstTurn);
    const secondTurn = harness.observeNextProviderTurn(asMessageId("user-message-unsupported-2"));

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-unsupported-2"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-unsupported-2"),
          role: "user",
          text: "second",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    await secondTurn.waitForRunning();

    expect(harness.sendTurn.mock.calls[1]?.[0]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5-codex",
      },
    });
  });

  it("starts a first turn on the requested provider instance even when it differs from the thread model", async () => {
    const harness = await createHarness({
      threadModelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
    });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-provider-first"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-provider-first"),
          role: "user",
          text: "hello claude",
          attachments: [],
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-4-6",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    expect(harness.startSession).toHaveBeenCalledTimes(1);
    // A different default model without a live owner is only a first opening.
    expect(harness.startSession.mock.calls[0]?.[2]).toBeUndefined();
    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-4-6",
      },
    });

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.session?.providerName).toBe("claudeAgent");
    expect(thread?.session?.providerInstanceId).toBe(ProviderInstanceId.make("claudeAgent"));
    expect(
      thread?.activities.find((activity) => activity.kind === "provider.turn.start.failed"),
    ).toBeUndefined();
  });

  it("switches providers instead of steering a stale active runtime and records the switch", async () => {
    const harness = await createHarness({
      threadModelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet-4-6",
      },
      liveSteer: "supported",
    });
    const threadId = ThreadId.make("thread-1");
    const createdAt = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-claude-before-switch"),
        threadId,
        message: {
          messageId: asMessageId("user-message-claude-before-switch"),
          role: "user",
          text: "start with claude",
          attachments: [],
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-sonnet-4-6",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    const claudeSession = harness.runtimeSessions[0];
    if (!claudeSession) {
      throw new Error("Expected the Claude runtime session to exist.");
    }
    harness.runtimeSessions[0] = {
      ...claudeSession,
      status: "running",
      activeTurnId: asTurnId("stale-claude-active-turn"),
    };
    const previousOwner = harness.runtimeSessions[0];

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-codex-provider-switch"),
        threadId,
        message: {
          messageId: asMessageId("user-message-codex-provider-switch"),
          role: "user",
          text: "continue with codex",
          attachments: [],
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.6-sol",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    await waitFor(async () => {
      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === threadId);
      return thread?.activities.some((activity) => activity.kind === "provider.switched") ?? false;
    });

    expect(harness.steerTurn).not.toHaveBeenCalled();
    expect(harness.startSession).toHaveBeenCalledTimes(2);
    expect(harness.startSession.mock.calls[1]?.[2]).toBe(previousOwner);
    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.6-sol",
      },
    });
    expect(harness.sendTurn.mock.calls[1]?.[0]).toMatchObject({
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.6-sol",
      },
    });

    const readModel = await harness.readModel();
    const switchActivity = readModel.threads
      .find((entry) => entry.id === threadId)
      ?.activities.find((activity) => activity.kind === "provider.switched");
    expect(switchActivity).toMatchObject({
      tone: "info",
      summary: "Switched from Claude to Codex · gpt-5.6-sol",
      turnId: asTurnId("turn-1"),
      payload: {
        fromProvider: ProviderDriverKind.make("claudeAgent"),
        fromProviderInstanceId: ProviderInstanceId.make("claudeAgent"),
        fromModel: "claude-sonnet-4-6",
        toProvider: ProviderDriverKind.make("codex"),
        toProviderInstanceId: ProviderInstanceId.make("codex"),
        toModel: "gpt-5.6-sol",
      },
    });
  });

  it("reuses the same provider session when runtime mode is unchanged", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = ThreadId.make("thread-1");
    const opened = Effect.runSync(Deferred.make<ProviderSession>());
    const firstAccepted = Effect.runSync(
      Deferred.make<Parameters<ProviderServiceShape["sendTurn"]>[0]>(),
    );
    const secondAccepted = Effect.runSync(
      Deferred.make<Parameters<ProviderServiceShape["sendTurn"]>[0]>(),
    );
    const originalStart = harness.startSession.getMockImplementation()!;
    const originalSend = harness.sendTurn.getMockImplementation()!;
    harness.startSession.mockImplementationOnce((id, request) =>
      originalStart(id, request).pipe(Effect.tap((session) => Deferred.succeed(opened, session))),
    );
    harness.sendTurn.mockImplementationOnce((request) =>
      originalSend(request).pipe(Effect.tap(() => Deferred.succeed(firstAccepted, request))),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-unchanged-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-unchanged-1"),
          role: "user",
          text: "first",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    // Opening and provider acceptance are distinct from the durable dispatch
    // receipt. Observe the successful effects, not mock invocation timing or
    // an incidental polling budget for asynchronous local preparation.
    expect(await Effect.runPromise(Deferred.await(opened))).toMatchObject({
      threadId,
      runtimeMode: "full-access",
    });
    expect(await Effect.runPromise(Deferred.await(firstAccepted))).toMatchObject({
      threadId,
      messageId: asMessageId("user-message-unchanged-1"),
    });
    expect(harness.startSession.mock.calls.length).toBe(1);
    expect(harness.sendTurn.mock.calls.length).toBe(1);
    await harness.drain();
    // Ordinary acknowledgement bookkeeping is forked beyond the serial worker
    // item. Its exact committed running marker must precede this fixture's
    // terminal readiness; drain alone cannot establish that causal boundary.
    await waitFor(async () => {
      const session = (await harness.readThreadDetail(threadId))?.session;
      return session?.status === "running" && session.activeTurnId === asTurnId("turn-1");
    });
    await harness.markThreadReady();
    harness.sendTurn.mockImplementationOnce((request) =>
      originalSend(request).pipe(Effect.tap(() => Deferred.succeed(secondAccepted, request))),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-unchanged-2"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-unchanged-2"),
          role: "user",
          text: "second",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    expect(await Effect.runPromise(Deferred.await(secondAccepted))).toMatchObject({
      threadId,
      messageId: asMessageId("user-message-unchanged-2"),
    });
    await harness.drain();
    expect(harness.sendTurn.mock.calls.length).toBe(2);
    expect(harness.startSession.mock.calls.length).toBe(1);
    expect(harness.stopSession.mock.calls.length).toBe(0);
  });

  it("keeps a durable turn intent unattempted until its exact preparation releases and provider effects succeed", async () => {
    const preparationEntered = Effect.runSync(Deferred.make<void>());
    const releasePreparation = Effect.runSync(Deferred.make<void>());
    const opened = Effect.runSync(Deferred.make<ProviderSession>());
    const accepted = Effect.runSync(
      Deferred.make<Parameters<ProviderServiceShape["sendTurn"]>[0]>(),
    );
    const harness = await createHarness({
      beforeProjectRead: Deferred.succeed(preparationEntered, undefined).pipe(
        Effect.andThen(Deferred.await(releasePreparation)),
      ),
    });
    const threadId = ThreadId.make("thread-1");
    const messageId = asMessageId("user-message-held-opening");
    const originalStart = harness.startSession.getMockImplementation()!;
    const originalSend = harness.sendTurn.getMockImplementation()!;
    harness.startSession.mockImplementationOnce((id, request) =>
      originalStart(id, request).pipe(Effect.tap((session) => Deferred.succeed(opened, session))),
    );
    harness.sendTurn.mockImplementationOnce((request) =>
      originalSend(request).pipe(Effect.tap(() => Deferred.succeed(accepted, request))),
    );
    try {
      const receipt = await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-turn-start-held-opening"),
          threadId,
          message: { messageId, role: "user", text: "Held synthetic preparation", attachments: [] },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "full-access",
          createdAt: "2026-01-01T00:00:00.000Z",
        }),
      );
      await Effect.runPromise(Deferred.await(preparationEntered));
      const persisted = await Effect.runPromise(
        harness.engine.readEvents(receipt.sequence - 1, 1).pipe(Stream.runHead),
      );
      // The exact intent is durable while the fixture deliberately owns a
      // preparation barrier. Neither queue scheduling nor a receipt can be
      // mistaken for opening a provider or successfully accepting its input.
      expect(Option.getOrUndefined(persisted)).toMatchObject({
        sequence: receipt.sequence,
        type: "thread.turn-start-requested",
        payload: { threadId, messageId },
      });
      expect(harness.startSession).not.toHaveBeenCalled();
      expect(harness.sendTurn).not.toHaveBeenCalled();
    } finally {
      // Release even when a readiness assertion fails. The harness's existing
      // scoped finalizers then retire its exact reactor/runtime, never a live
      // provider, another process or a separately admitted test operation.
      await Effect.runPromise(Deferred.succeed(releasePreparation, undefined));
    }
    expect(await Effect.runPromise(Deferred.await(opened))).toMatchObject({
      threadId,
      runtimeMode: "full-access",
    });
    expect(await Effect.runPromise(Deferred.await(accepted))).toMatchObject({
      threadId,
      messageId,
    });
    await harness.drain();
    await waitFor(async () => {
      const session = (await harness.readThreadDetail(threadId))?.session;
      return session?.status === "running" && session.activeTurnId === asTurnId("turn-1");
    });
    expect(harness.startSession).toHaveBeenCalledTimes(1);
    expect(harness.sendTurn).toHaveBeenCalledTimes(1);
    expect(harness.stopSession).not.toHaveBeenCalled();
  });

  it("restarts an existing Codex thread on a compatible requested instance", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-compatible-codex-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-compatible-codex-1"),
          role: "user",
          text: "first",
          attachments: [],
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await harness.markThreadReady();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-compatible-codex-2"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-compatible-codex-2"),
          role: "user",
          text: "second",
          attachments: [],
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex_work"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 2);

    expect(harness.startSession).toHaveBeenCalledTimes(2);
    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex_work"),
      resumeCursor: { opaque: "resume-1" },
    });

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.session?.providerInstanceId).toBe(ProviderInstanceId.make("codex_work"));
  });

  it("restarts the provider session when the thread workspace changes", async () => {
    const harness = await createHarness({
      distinctNativeTurns: true,
      threadModelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet-4-6",
      },
    });
    const now = "2026-01-01T00:00:00.000Z";
    const firstTurn = harness.observeNextProviderTurn(asMessageId("user-message-workspace-1"), {
      opening: true,
    });

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-workspace-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-workspace-1"),
          role: "user",
          text: "first in project root",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await harness.markThreadReady(undefined, undefined, firstTurn);
    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      cwd: "/tmp/provider-project",
    });

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-worktree-change"),
        threadId: ThreadId.make("thread-1"),
        worktreePath: "/tmp/provider-project-worktree",
      }),
    );

    const secondTurn = harness.observeNextProviderTurn(asMessageId("user-message-workspace-2"), {
      opening: true,
    });
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-workspace-2"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-workspace-2"),
          role: "user",
          text: "second in worktree",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 2);
    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    await secondTurn.waitForRunning();
    expect(harness.stopSession.mock.calls.length).toBe(0);
    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      cwd: "/tmp/provider-project-worktree",
      resumeCursor: { opaque: "resume-1" },
      modelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet-4-6",
      },
      runtimeMode: "full-access",
    });
  });

  it("compares Claude settings with the live query after reattachment and a scheduled override", async () => {
    const threadId = ThreadId.make("thread-1");
    const account = ProviderInstanceId.make("claudeAgent");
    const selection = (fastMode: boolean) =>
      createModelSelection(account, "claude-opus-5-5", [{ id: "fastMode", value: fastMode }]);
    const harness = await createHarness({
      threadModelSelection: selection(false),
      distinctNativeTurns: true,
    });

    // First simulate a retained query with a cold reactor cache. Then model a
    // scheduled opening that changed a launch-only setting without changing
    // the user's saved selection or the last manual command in that cache.
    for (const fastMode of [false, true]) {
      const now = fastMode ? "2026-01-01T00:00:02.000Z" : "2026-01-01T00:00:01.000Z";
      const subagentRuntimeId = SubagentRuntimeId.make(crypto.randomUUID());
      const session = {
        threadId,
        providerInstanceId: account,
        subagentRuntimeId,
        status: "ready" as const,
        runtimeMode: "full-access" as const,
        updatedAt: now,
      };
      harness.runtimeSessions.splice(0, 1, {
        ...session,
        provider: ProviderDriverKind.make("claudeAgent"),
        model: selection(fastMode).model,
        modelSelection: selection(fastMode),
        cwd: "/tmp/provider-project",
        resumeCursor: { opaque: "retained-query" },
        createdAt: now,
      });
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make(`cmd-claude-query-${subagentRuntimeId}`),
          threadId,
          session: {
            ...session,
            providerName: "claudeAgent",
            activeTurnId: null,
            lastError: null,
          },
          createdAt: now,
        }),
      );

      const messageId = asMessageId(`message-claude-query-${subagentRuntimeId}`);
      const turn = harness.observeNextProviderTurn(messageId);
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(`cmd-claude-send-${subagentRuntimeId}`),
          threadId,
          message: { messageId, role: "user", text: "Continue", attachments: [] },
          modelSelection: selection(false),
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "full-access",
          createdAt: now,
        }),
      );
      await harness.markThreadReady(threadId, now, turn);
      expect(harness.startSession).toHaveBeenCalledTimes(fastMode ? 1 : 0);
    }
    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      modelSelection: selection(false),
      resumeCursor: { opaque: "retained-query" },
    });
    expect(harness.sendTurn).toHaveBeenCalledTimes(2);
  });

  it("restarts claude sessions when claude effort changes", async () => {
    const harness = await createHarness({
      distinctNativeTurns: true,
      threadModelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet-4-6",
      },
    });
    const now = "2026-01-01T00:00:00.000Z";
    const firstTurn = harness.observeNextProviderTurn(asMessageId("user-message-claude-effort-1"), {
      opening: true,
    });

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-claude-effort-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-claude-effort-1"),
          role: "user",
          text: "first claude turn",
          attachments: [],
        },
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-sonnet-4-6",
          [{ id: "effort", value: "medium" }],
        ),
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await harness.markThreadReady(undefined, undefined, firstTurn);

    const secondTurn = harness.observeNextProviderTurn(
      asMessageId("user-message-claude-effort-2"),
      {
        opening: true,
      },
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-claude-effort-2"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-claude-effort-2"),
          role: "user",
          text: "second claude turn",
          attachments: [],
        },
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-sonnet-4-6",
          [{ id: "effort", value: "max" }],
        ),
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 2);
    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    await secondTurn.waitForRunning();
    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
      resumeCursor: { opaque: "resume-1" },
      modelSelection: createModelSelection(
        ProviderInstanceId.make("claudeAgent"),
        "claude-sonnet-4-6",
        [{ id: "effort", value: "max" }],
      ),
    });
  });

  it("restart-resumes Grok for reasoning and model changes without dropping native context", async () => {
    const initialSelection = createModelSelection(ProviderInstanceId.make("grok"), "grok-4.6", [
      { id: "reasoningEffort", value: "high" },
    ]);
    const harness = await createHarness({
      threadModelSelection: initialSelection,
      sessionModelSwitch: "restart-resume",
      distinctNativeTurns: true,
    });
    const now = "2026-01-01T00:00:00.000Z";
    const firstTurn = harness.observeNextProviderTurn(
      asMessageId("user-message-grok-restart-resume-1"),
      { opening: true },
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-grok-restart-resume-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-grok-restart-resume-1"),
          role: "user",
          text: "first grok turn",
          attachments: [],
        },
        modelSelection: initialSelection,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );
    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await harness.markThreadReady(undefined, undefined, firstTurn);

    const lowerEffortSelection = createModelSelection(ProviderInstanceId.make("grok"), "grok-4.6", [
      { id: "reasoningEffort", value: "low" },
    ]);
    const lowerEffortTurn = harness.observeNextProviderTurn(
      asMessageId("user-message-grok-restart-resume-2"),
      { opening: true },
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-grok-restart-resume-2"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-grok-restart-resume-2"),
          role: "user",
          text: "use lower effort",
          attachments: [],
        },
        modelSelection: lowerEffortSelection,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );
    await waitFor(() => harness.startSession.mock.calls.length === 2);
    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
      resumeCursor: { opaque: "resume-1" },
      modelSelection: lowerEffortSelection,
    });
    await harness.markThreadReady(undefined, undefined, lowerEffortTurn);

    const changedModelSelection = createModelSelection(
      ProviderInstanceId.make("grok"),
      "grok-4.5",
      [{ id: "reasoningEffort", value: "low" }],
    );
    const changedModelTurn = harness.observeNextProviderTurn(
      asMessageId("user-message-grok-restart-resume-3"),
      { opening: true },
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-grok-restart-resume-3"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-grok-restart-resume-3"),
          role: "user",
          text: "switch models",
          attachments: [],
        },
        modelSelection: changedModelSelection,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );
    await waitFor(() => harness.startSession.mock.calls.length === 3);
    await waitFor(() => harness.sendTurn.mock.calls.length === 3);
    expect(harness.startSession.mock.calls[2]?.[1]).toMatchObject({
      resumeCursor: { opaque: "resume-1" },
      modelSelection: changedModelSelection,
    });
    expect(harness.sendTurn.mock.calls[2]?.[0]).toMatchObject({
      modelSelection: changedModelSelection,
    });
    await harness.markThreadReady(undefined, undefined, changedModelTurn);

    // Simulate an idle native owner admitted by a version that still supported Plan.
    harness.runtimeSessions[0] = { ...harness.runtimeSessions[0]!, interactionMode: "plan" };
    const currentTurn = harness.observeNextProviderTurn(
      asMessageId("user-message-grok-restart-resume-current-workflow"),
      { opening: true },
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-grok-restart-resume-current-workflow"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-grok-restart-resume-current-workflow"),
          role: "user",
          text: "make a change",
          attachments: [],
        },
        modelSelection: changedModelSelection,
        interactionMode: "default",
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );
    await waitFor(() => harness.startSession.mock.calls.length === 4);
    expect(harness.startSession.mock.calls[3]?.[1]).toMatchObject({
      resumeCursor: { opaque: "resume-1" },
      interactionMode: "default",
      runtimeMode: "full-access",
    });
    await currentTurn.waitForRunning();
  });

  it("starts a fresh provider session without resume state when a thread switches drivers", async () => {
    const harness = await createHarness({
      threadModelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet-4-6",
      },
    });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-claude-before-cross-provider-switch"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-claude-before-cross-provider-switch"),
          role: "user",
          text: "first claude turn",
          attachments: [],
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-sonnet-4-6",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.message.assistant.delta",
        commandId: CommandId.make("cmd-assistant-claude-before-cross-provider-switch"),
        threadId: ThreadId.make("thread-1"),
        messageId: asMessageId("assistant-message-claude-before-cross-provider-switch"),
        turnId: asTurnId("turn-1"),
        delta: "Claude inspected the workspace and changed apps/server/src/provider.ts.",
        createdAt: now,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.message.assistant.complete",
        commandId: CommandId.make("cmd-assistant-claude-complete-before-cross-provider-switch"),
        threadId: ThreadId.make("thread-1"),
        messageId: asMessageId("assistant-message-claude-before-cross-provider-switch"),
        turnId: asTurnId("turn-1"),
        createdAt: now,
      }),
    );
    await waitFor(async () => {
      const thread = (await harness.readModel()).threads.find(
        (entry) => entry.id === ThreadId.make("thread-1"),
      );
      return (
        thread?.messages.some(
          (message) =>
            message.id === "assistant-message-claude-before-cross-provider-switch" &&
            message.role === "assistant" &&
            message.text.includes("Claude inspected the workspace") &&
            !message.streaming,
        ) ?? false
      );
    });
    await harness.markThreadReady();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-codex-after-cross-provider-switch"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-codex-after-cross-provider-switch"),
          role: "user",
          text: "continue with codex",
          attachments: [],
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.3-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 2);
    await waitFor(() => harness.sendTurn.mock.calls.length === 2);

    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.3-codex",
      },
      runtimeMode: "full-access",
    });
    expect(harness.startSession.mock.calls[1]?.[1]).not.toHaveProperty("resumeCursor");
    expect(harness.sendTurn.mock.calls[1]?.[0]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.3-codex",
      },
    });
    const codexTurnInput = harness.sendTurn.mock.calls[1]?.[0];
    const codexPrompt =
      typeof codexTurnInput === "object" &&
      codexTurnInput !== null &&
      "input" in codexTurnInput &&
      typeof codexTurnInput.input === "string"
        ? codexTurnInput.input
        : "";
    expect(codexPrompt).toContain("You are taking over an existing Cafe Code chat");
    expect(codexPrompt).toContain("User:\nfirst claude turn");
    expect(codexPrompt).toContain("Assistant:\nClaude inspected the workspace");
    expect(codexPrompt).toContain("Current user request:\ncontinue with codex");
  });

  it("ignores stale unknown persisted session instances when starting the selected provider", async () => {
    const harness = await createHarness({
      threadModelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-fable-5",
        options: [
          { id: "effort", value: "max" },
          { id: "contextWindow", value: "1m" },
        ],
      },
      missingProviderInstanceIds: new Set(["codex"]),
    });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-stale-unknown-instance"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "ready",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError:
            "Thread 'thread-1' references unknown provider instance 'codex'. The instance is not configured in this build.",
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-after-stale-session-instance"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-after-stale-session-instance"),
          role: "user",
          text: "continue with the selected Claude model",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-fable-5",
        options: [
          { id: "effort", value: "max" },
          { id: "contextWindow", value: "1m" },
        ],
      },
      runtimeMode: "full-access",
    });
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
    });

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.session?.providerName).toBe(ProviderDriverKind.make("claudeAgent"));
    expect(thread?.session?.providerInstanceId).toBe(ProviderInstanceId.make("claudeAgent"));
    expect(thread?.session?.lastError).toBeNull();
  });

  it("materializes Gemini Build with native bypass for the exact configured account", async () => {
    const instanceId = ProviderInstanceId.make("gemini-secondary");
    const modelSelection = { instanceId, model: "synthetic-gemini-model" };
    const harness = await createHarness({
      threadModelSelection: modelSelection,
      distinctNativeTurns: true,
    });
    const threadId = ThreadId.make("thread-1");
    const messageId = asMessageId("gemini-build-message");
    const owner = harness.observeNextProviderTurn(messageId, { opening: true });
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("gemini-build-default"),
        threadId,
        message: { messageId, role: "user", text: "Build", attachments: [] },
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );
    await owner.waitForRunning();
    expect(harness.startSession).toHaveBeenCalledExactlyOnceWith(
      threadId,
      expect.objectContaining({
        provider: "gemini",
        providerInstanceId: instanceId,
        runtimeMode: "full-access",
        interactionMode: "gemini-bypass",
      }),
    );
    expect(harness.sendTurn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ threadId, messageId, interactionMode: "gemini-bypass" }),
    );
    expect((await harness.readThreadDetail(threadId))?.interactionMode).toBe("default");
  });

  it.each(["approval-required", "auto-accept-edits"] as const)(
    "reconciles an existing $0 native owner to Full access before dispatch",
    async (initialMode) => {
      const requestedMode = "full-access";
      const harness = await createHarness({
        distinctNativeTurns: true,
        threadModelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-4-6",
        },
      });
      const threadId = ThreadId.make("thread-1");
      const firstMessageId = asMessageId("native-mode-initial-message");
      const firstOwner = harness.observeNextProviderTurn(firstMessageId, {
        threadId,
        opening: true,
      });
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("native-mode-initial-command"),
          threadId,
          message: {
            messageId: firstMessageId,
            role: "user",
            text: "first",
            attachments: [],
          },
          runtimeMode: initialMode,
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          createdAt: "2026-01-01T00:00:01.000Z",
        }),
      );
      await harness.markThreadReady(threadId, "2026-01-01T00:00:02.000Z", firstOwner);
      // Represent the real native owner of an upgraded chat. The desired
      // projection is already Full access and cannot attest native adoption.
      const originalSession = { ...harness.runtimeSessions[0]!, runtimeMode: initialMode };
      harness.runtimeSessions.splice(0, 1, originalSession);
      const detail = (await harness.readThreadDetail(threadId))!;
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("legacy-native-owner"),
          threadId,
          session: {
            ...detail.session!,
            runtimeMode: initialMode,
            updatedAt: "2026-01-01T00:00:02.250Z",
          },
          createdAt: "2026-01-01T00:00:02.250Z",
        }),
      );
      expect(originalSession).toMatchObject({
        provider: "claudeAgent",
        providerInstanceId: "claudeAgent",
        runtimeMode: initialMode,
        status: "ready",
      });
      expect(harness.startSession.mock.calls).toHaveLength(1);

      // A refused materialization preserves the old native owner while the
      // desired chat policy is already Full access. Observe the
      // exact failed effect before draining its admitted worker; a mock call
      // alone would precede the failure and cannot qualify this divergence.
      const refusal = new ProviderAdapterRequestError({
        provider: "claudeAgent",
        method: "startSession",
        detail: "Synthetic replacement refused before changing the native owner.",
      });
      const refusedOpening = Effect.runSync(
        Deferred.make<{
          readonly threadId: ThreadId;
          readonly request: Parameters<ProviderServiceShape["startSession"]>[1];
          readonly error: ProviderAdapterRequestError;
        }>(),
      );
      harness.startSession.mockImplementationOnce((requestedThreadId, request) =>
        Effect.fail(refusal).pipe(
          Effect.tapError((error) =>
            Deferred.succeed(refusedOpening, { threadId: requestedThreadId, request, error }),
          ),
        ),
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make("native-mode-requested-policy"),
          threadId,
          runtimeMode: requestedMode,
          createdAt: "2026-01-01T00:00:02.500Z",
        }),
      );
      const failedOpening = await harness.awaitOwnedObserver(Deferred.await(refusedOpening));
      expect(failedOpening.error).toBe(refusal);
      expect(failedOpening).toMatchObject({
        threadId,
        request: {
          threadId,
          providerInstanceId: "claudeAgent",
          runtimeMode: requestedMode,
          resumeCursor: originalSession.resumeCursor,
        },
      });
      await harness.drain();
      expect(harness.runtimeSessions[0]).toBe(originalSession);
      expect((await harness.readThreadDetail(threadId))?.runtimeMode).toBe(requestedMode);
      expect((await harness.readThreadDetail(threadId))?.session?.runtimeMode).toBe(initialMode);
      expect(harness.startSession.mock.calls).toHaveLength(2);
      expect(harness.sendTurn.mock.calls).toHaveLength(1);
      expect(harness.stopSession.mock.calls).toHaveLength(0);
      const openingAttemptsBeforeRetry = harness.startSession.mock.calls.length;

      // Arm exact opening and acceptance receipts before committing the new
      // intent. The real projection pipeline will update both visible modes;
      // do not manufacture projected equality or replace the original fake
      // provider's opening/acceptance behavior in order to assert the result.
      const opened = Effect.runSync(Deferred.make<ProviderSession>());
      const originalStart = harness.startSession.getMockImplementation()!;
      harness.startSession.mockImplementationOnce((requestedThreadId, request) =>
        originalStart(requestedThreadId, request).pipe(
          Effect.tap((session) => Deferred.succeed(opened, session)),
        ),
      );
      const secondMessageId = asMessageId("native-mode-updated-message");
      const secondOwner = harness.observeNextProviderTurn(secondMessageId, { threadId });
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("native-mode-updated-command"),
          threadId,
          message: {
            messageId: secondMessageId,
            role: "user",
            text: "continue with the selected access policy",
            attachments: [],
          },
          runtimeMode: requestedMode,
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          createdAt: "2026-01-01T00:00:03.000Z",
        }),
      );
      await secondOwner.waitForRunning();
      // The broken path accepts the second message on its original owner
      // without making a successful replacement. Fail there directly, then
      // qualify positive opening through the original effect's exact receipt.
      expect(harness.startSession.mock.calls).toHaveLength(openingAttemptsBeforeRetry + 1);
      const replacement = await harness.awaitOwnedObserver(Deferred.await(opened));
      expect(replacement).toMatchObject({
        threadId,
        provider: "claudeAgent",
        providerInstanceId: "claudeAgent",
        runtimeMode: requestedMode,
        resumeCursor: originalSession.resumeCursor,
      });
      expect(replacement).not.toBe(originalSession);
      expect(harness.runtimeSessions[0]?.runtimeMode).toBe(requestedMode);
      expect(harness.startSession.mock.calls[openingAttemptsBeforeRetry]?.[1]).toMatchObject({
        threadId,
        providerInstanceId: "claudeAgent",
        runtimeMode: requestedMode,
        resumeCursor: originalSession.resumeCursor,
      });
      expect(harness.sendTurn.mock.calls).toHaveLength(2);
      expect(harness.stopSession.mock.calls).toHaveLength(0);
      expect((await harness.readThreadDetail(threadId))?.session?.runtimeMode).toBe(requestedMode);
    },
  );

  it("starts a fresh provider session when a bound idle thread switches drivers", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-provider-switch-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-provider-switch-1"),
          role: "user",
          text: "first",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await harness.markThreadReady();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-provider-switch-2"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-provider-switch-2"),
          role: "user",
          text: "second",
          attachments: [],
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-4-6",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 2);
    await waitFor(() => harness.sendTurn.mock.calls.length === 2);

    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-4-6",
      },
      runtimeMode: "full-access",
    });
    expect(harness.startSession.mock.calls[1]?.[1]).not.toHaveProperty("resumeCursor");
    expect(harness.stopSession.mock.calls.length).toBe(0);

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.session?.threadId).toBe("thread-1");
    expect(thread?.session?.providerName).toBe("claudeAgent");
    expect(thread?.session?.runtimeMode).toBe("full-access");
    expect(
      thread?.activities.some((activity) => activity.kind === "provider.turn.start.failed"),
    ).toBe(false);
  });

  it("starts the requested provider after the existing thread session has stopped", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-stopped-provider-switch"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "stopped",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-stopped-provider-switch"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-stopped-provider-switch"),
          role: "user",
          text: "continue with claude",
          attachments: [],
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-4-6",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-4-6",
      },
      runtimeMode: "full-access",
    });
    expect(harness.startSession.mock.calls[0]?.[1]).not.toHaveProperty("resumeCursor");
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.session?.providerName).toBe("claudeAgent");
    expect(
      thread?.activities.some((activity) => activity.kind === "provider.turn.start.failed"),
    ).toBe(false);
  });

  it.each(["success", "cleanup failure"] as const)(
    "reacts to thread.turn.interrupt-requested by calling provider interrupt (%s)",
    async (outcome) => {
      const harness = await createHarness();
      if (outcome === "cleanup failure") {
        harness.interruptTurn.mockReturnValueOnce(
          Effect.die(new Error("VisualizationApiError: /private/session/connection.json")),
        );
      }
      const now = "2026-01-01T00:00:00.000Z";

      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("cmd-session-set"),
          threadId: ThreadId.make("thread-1"),
          session: {
            threadId: ThreadId.make("thread-1"),
            status: "running",
            providerName: "codex",
            runtimeMode: "full-access",
            activeTurnId: asTurnId("turn-1"),
            lastError: null,
            updatedAt: now,
          },
          createdAt: now,
        }),
      );

      const interruptReceipt = await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.interrupt",
          commandId: CommandId.make("cmd-turn-interrupt"),
          threadId: ThreadId.make("thread-1"),
          turnId: asTurnId("turn-1"),
          createdAt: now,
        }),
      );

      await waitFor(() => harness.interruptTurn.mock.calls.length === 1);
      expect(harness.interruptTurn.mock.calls[0]?.[0]).toEqual({
        threadId: "thread-1",
        turnId: "turn-1",
      });
      await waitFor(async () => {
        const readModel = await harness.readModel();
        const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
        if (outcome === "cleanup failure") {
          const failure = thread?.activities.find(
            (entry) => entry.kind === "provider.turn.interrupt.failed",
          );
          if (!failure) return false;
          expect(failure.payload).toMatchObject({
            detail: expect.stringContaining("couldn't confirm that the provider stopped"),
          });
          expect(JSON.stringify(failure)).not.toContain("private/session");
          return true;
        }
        const activity = thread?.activities.find(
          (activity) => activity.kind === "provider.turn.interrupt.completed",
        );
        if (!activity) return false;
        expect(activity).toMatchObject({
          turnId: asTurnId("turn-1"),
          payload: { requestedAt: now, interruptIntentSequence: interruptReceipt.sequence },
        });
        return true;
      });
    },
  );

  it("pauses and durably synchronizes an active Codex goal after interrupt", async () => {
    const harness = await createHarness({ threadGoals: "supported" });
    const threadId = ThreadId.make("thread-1");
    const turnId = asTurnId("turn-with-active-goal");

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.goal.set",
        commandId: CommandId.make("cmd-goal-before-interrupt"),
        threadId,
        objective: "Continue autonomously",
        status: "active",
        tokenBudget: null,
        expectedUpdatedAt: null,
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );
    await waitFor(() => harness.setGoal.mock.calls.length === 1);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-running-session-before-goal-interrupt"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "full-access",
          activeTurnId: turnId,
          lastError: null,
          updatedAt: "2026-01-01T00:00:02.000Z",
        },
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.interrupt",
        commandId: CommandId.make("cmd-interrupt-active-goal"),
        threadId,
        turnId,
        createdAt: "2026-01-01T00:00:03.000Z",
      }),
    );

    await waitFor(() => harness.interruptTurn.mock.calls.length === 1);
    await waitFor(() => harness.setGoal.mock.calls.length === 2);
    expect(harness.setGoal.mock.calls[1]?.[0]).toEqual({
      threadId,
      status: "paused",
    });

    await waitFor(async () => {
      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === threadId);
      // Goal synchronization and the interrupt-completed activity are separate
      // durable writes. Observing the first does not prove the second exists.
      return (
        thread?.goal?.status === "paused" &&
        thread.activities.some((activity) => activity.kind === "provider.turn.interrupt.completed")
      );
    });
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === threadId);
    expect(thread?.goal?.status).toBe("paused");
    expect(
      thread?.activities.some((activity) => activity.kind === "provider.turn.interrupt.completed"),
    ).toBe(true);
  });

  it("retargets provider interrupts to the runtime active turn when projection is stale", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = ThreadId.make("thread-1");
    const projectedTurnId = asTurnId("projected-stale-turn");
    const runtimeActiveTurnId = asTurnId("runtime-active-turn");

    harness.runtimeSessions.push({
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      status: "running",
      runtimeMode: "full-access",
      threadId,
      activeTurnId: runtimeActiveTurnId,
      resumeCursor: { opaque: "resume-runtime-active" },
      createdAt: now,
      updatedAt: now,
    });

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-stale-interrupt"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "full-access",
          activeTurnId: projectedTurnId,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.interrupt",
        commandId: CommandId.make("cmd-turn-interrupt-retarget"),
        threadId,
        createdAt: now,
      }),
    );

    await waitFor(() => harness.interruptTurn.mock.calls.length === 1);
    expect(harness.interruptTurn.mock.calls[0]?.[0]).toEqual({
      threadId,
      turnId: runtimeActiveTurnId,
    });

    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    expect(
      thread?.activities.find(
        (activity) =>
          activity.kind === "runtime.warning" &&
          activity.summary === "Interrupt retargeted to provider active turn",
      ),
    ).toMatchObject({
      turnId: runtimeActiveTurnId,
      payload: {
        projectedTurnId,
        runtimeActiveTurnId,
      },
    });
  });

  it("falls back to the session active turn id for provider interrupts", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-interrupt-fallback"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "running",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: asTurnId("turn-from-session"),
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.interrupt",
        commandId: CommandId.make("cmd-turn-interrupt-fallback"),
        threadId: ThreadId.make("thread-1"),
        createdAt: now,
      }),
    );

    await waitFor(() => harness.interruptTurn.mock.calls.length === 1);
    expect(harness.interruptTurn.mock.calls[0]?.[0]).toEqual({
      threadId: "thread-1",
      turnId: "turn-from-session",
    });
  });

  it("routes live steer requests to providers that support steering", async () => {
    const harness = await createHarness({ liveSteer: "supported" });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-steer"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "full-access",
          activeTurnId: asTurnId("turn-1"),
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    const steerReceipt = await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.steer",
        commandId: CommandId.make("cmd-turn-steer"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-steer"),
          role: "user",
          text: "adjust course",
          attachments: [],
        },
        createdAt: now,
      }),
    );

    await waitFor(() => harness.steerTurn.mock.calls.length === 1);
    expect(harness.sendTurn.mock.calls.length).toBe(0);
    expect(harness.steerTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      expectedTurnId: asTurnId("turn-1"),
      messageId: asMessageId("user-message-steer"),
      intentSequence: steerReceipt.sequence,
      input: "adjust course",
    });
    await waitFor(async () => {
      const thread = (await harness.readModel()).threads.find(
        (entry) => entry.id === ThreadId.make("thread-1"),
      );
      return (
        thread?.activities.some((activity) => {
          const payload = activity.payload as Readonly<Record<string, unknown>> | undefined;
          return (
            activity.kind === "provider.turn.steer.accepted" &&
            activity.turnId === asTurnId("turn-1") &&
            payload?.messageId === asMessageId("user-message-steer")
          );
        }) ?? false
      );
    });
  });

  it.each(
    (["now", "next", "later"] as const).flatMap((deliveryPriority) =>
      (["unchanged", "account", "runtime"] as const).map((change) => ({
        deliveryPriority,
        change,
      })),
    ),
  )(
    "retains $deliveryPriority recipient across durable reactor admission ($change)",
    async ({ deliveryPriority, change }) => {
      const account = ProviderInstanceId.make("claudeAgent");
      const preparationEntered = Effect.runSync(Deferred.make<void>());
      const releasePreparation = Effect.runSync(Deferred.make<void>());
      const harness = await createHarness({
        beforeProjectRead: Deferred.succeed(preparationEntered, undefined).pipe(
          Effect.andThen(Deferred.await(releasePreparation)),
        ),
        liveSteer: "supported",
        threadModelSelection: { instanceId: account, model: "claude-fable-5-1" },
      });
      const threadId = ThreadId.make("thread-1");
      const activeTurnId = asTurnId("priority-admitted-turn");
      const subagentRuntimeId = "b4613f5d-dd81-4c5d-a49f-8f51e331ef51";
      const now = "2026-01-01T00:00:01.000Z";
      const session = {
        threadId,
        providerName: "claudeAgent",
        providerInstanceId: account,
        status: "running" as const,
        runtimeMode: "full-access" as const,
        subagentRuntimeId,
        activeTurnId,
        lastError: null,
        updatedAt: now,
      };
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("priority-seed-session"),
          threadId,
          session,
          createdAt: now,
        }),
      );
      const expectedPrioritySession = {
        providerInstanceId: account,
        subagentRuntimeId,
        activeTurnId,
      };
      const accepted = Effect.runSync(
        Deferred.make<Parameters<ProviderServiceShape["steerTurn"]>[0]>(),
      );
      if (change === "unchanged") {
        const originalSteer = harness.steerTurn.getMockImplementation()!;
        // The reactor forks delivery after admitted preparation. Its worker
        // drain is not completion of this exact provider effect.
        harness.steerTurn.mockImplementationOnce((input) =>
          originalSteer(input).pipe(Effect.tap(() => Deferred.succeed(accepted, input))),
        );
      }
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.steer",
          commandId: CommandId.make("priority-admit"),
          threadId,
          deliveryPriority,
          expectedPrioritySession,
          message: {
            messageId: asMessageId("priority-message"),
            role: "user",
            text: "Bound guidance",
            attachments: [],
          },
          createdAt: now,
        }),
      );
      await Effect.runPromise(Deferred.await(preparationEntered));
      // Pause consumption until after the durable command has committed, then
      // replace its recipient without changing the turn spelling. Account and
      // runtime checks must work independently of the existing turn fence.
      if (change !== "unchanged") {
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("priority-replace-session"),
            threadId,
            session: {
              ...session,
              ...(change === "account"
                ? { providerInstanceId: ProviderInstanceId.make("claude-other") }
                : { subagentRuntimeId: "a992f68b-fdb9-49b7-bc63-cc662b177b46" }),
              updatedAt: "2026-01-01T00:00:02.000Z",
            },
            createdAt: "2026-01-01T00:00:02.000Z",
          }),
        );
      }
      await Effect.runPromise(Deferred.succeed(releasePreparation, undefined));
      await harness.drain();
      if (change === "unchanged") {
        expect(await harness.awaitOwnedObserver(Deferred.await(accepted))).toMatchObject({
          threadId,
          messageId: asMessageId("priority-message"),
          deliveryPriority,
          expectedPrioritySession,
          expectedTurnId: activeTurnId,
        });
        expect(harness.steerTurn).toHaveBeenCalledTimes(1);
        expect(harness.steerTurn.mock.calls[0]?.[0]).toMatchObject({
          deliveryPriority,
          expectedPrioritySession,
          expectedTurnId: activeTurnId,
        });
      } else {
        expect(harness.steerTurn).not.toHaveBeenCalled();
        expect(harness.startSession).not.toHaveBeenCalled();
        const current = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
        const failure = current?.activities.find(
          (activity) => activity.kind === "provider.turn.steer.failed",
        );
        expect(failure?.summary).toBe("Explicit-priority message was not delivered");
        expect(failure?.payload).not.toMatchObject({ retryableFollowUp: true });
      }
      expect(harness.sendTurn).not.toHaveBeenCalled();
    },
  );

  it("delivers two durable steers in order without waiting for provider processing", async () => {
    const harness = await createHarness({ liveSteer: "supported" });
    const threadId = ThreadId.make("thread-1");
    const expectedTurnId = asTurnId("turn-1");
    await harness.setRunningCodexTurn(expectedTurnId, "2026-01-01T00:00:01.000Z");
    const firstAck = Effect.runSync(
      Deferred.make<{ readonly threadId: ThreadId; readonly turnId: TurnId }>(),
    );
    harness.steerTurn.mockImplementationOnce(() => Deferred.await(firstAck));
    const commands = ["first", "second"].map((name, index) => ({
      type: "thread.turn.steer" as const,
      commandId: CommandId.make(`cmd-consecutive-steer-${name}`),
      threadId,
      message: {
        messageId: asMessageId(`message-consecutive-steer-${name}`),
        role: "user" as const,
        text: `${name} correction`,
        attachments: [],
      },
      createdAt: `2026-01-01T00:00:0${index + 2}.000Z`,
    }));

    await Effect.runPromise(harness.engine.dispatch(commands[0]!));
    await waitFor(() => harness.steerTurn.mock.calls.length === 1);
    await Effect.runPromise(harness.engine.dispatch(commands[1]!));
    // Admission is durable and ordered, but the first provider ACK is not a
    // processing barrier for a second message. Replaying the second command
    // receipt must not append or deliver that input twice.
    await Effect.runPromise(harness.engine.dispatch(commands[1]!));
    await waitFor(() => harness.steerTurn.mock.calls.length === 2);

    await Effect.runPromise(Deferred.succeed(firstAck, { threadId, turnId: expectedTurnId }));
    await harness.drain();
    await waitFor(async () => {
      const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
      return (
        thread?.activities.filter((activity) => activity.kind === "provider.turn.steer.accepted")
          .length === 2
      );
    });
    expect(harness.steerTurn.mock.calls.map(([input]) => input.messageId)).toEqual(
      commands.map((command) => command.message.messageId),
    );
    expect(
      harness.steerTurn.mock.calls.every(([input]) => input.expectedTurnId === expectedTurnId),
    ).toBe(true);
    expect(harness.sendTurn).not.toHaveBeenCalled();
    expect(harness.interruptTurn).not.toHaveBeenCalled();
    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId)!;
    expect(
      thread.messages.filter((message) =>
        commands.some((command) => command.message.messageId === message.id),
      ),
    ).toHaveLength(2);
    expect(
      thread.activities.filter((activity) => activity.kind === "provider.turn.steer.accepted"),
    ).toHaveLength(2);
  });

  it("starts a fresh chat while a saved steer replay read is parked, then replays only the exact steer", async () => {
    const harness = await createHarness({ liveSteer: "supported", startReactor: false });
    const threadId = ThreadId.make("thread-1");
    const expectedTurnId = asTurnId("turn-crash-before-steer-call");
    const messageId = asMessageId("message-crash-before-steer-call");
    await harness.setRunningCodexTurn(expectedTurnId, "2026-01-01T00:00:01.000Z");
    harness.steerTurn.mockImplementationOnce(() =>
      Effect.succeed({ threadId, turnId: expectedTurnId }),
    );

    const receipt = await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.steer",
        commandId: CommandId.make("cmd-crash-before-steer-call"),
        threadId,
        message: {
          messageId,
          role: "user",
          text: "deliver after restart",
          attachments: [],
        },
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );
    expect(harness.steerTurn).not.toHaveBeenCalled();

    // Gate the real event read at the persisted intent, without replacing any
    // event, receipt or queue behavior. Startup and new user work must be
    // independent of this historical read.
    const releaseReplayRead = Effect.runSync(Deferred.make<void>());
    const releaseReplay = Deferred.succeed(releaseReplayRead, undefined);
    const readEvents = harness.engine.readEvents;
    let replayParked = false;
    const readSpy = vi.spyOn(harness.engine, "readEvents").mockImplementation((sequence, limit) => {
      const events = readEvents(sequence, limit);
      if (sequence !== receipt.sequence - 1) return events;
      return Stream.unwrap(
        Effect.sync(() => {
          replayParked = true;
        }).pipe(Effect.andThen(Deferred.await(releaseReplayRead)), Effect.as(events)),
      );
    });
    await harness.addFixtureFinalizer(
      releaseReplay.pipe(Effect.andThen(Effect.sync(() => readSpy.mockRestore()))),
    );
    let startupSettled = false;
    const started = harness.startReactor().finally(() => {
      startupSettled = true;
    });
    void started.catch(() => undefined);
    try {
      await waitFor(() => replayParked && startupSettled).catch((cause: unknown) => {
        throw new Error("The reactor did not become ready while its saved steer read was parked.", {
          cause,
        });
      });
      await started;

      const freshThreadId = ThreadId.make("fresh-chat-during-steer-replay");
      const freshMessageId = asMessageId("fresh-message-during-steer-replay");
      const createdAt = "2026-01-01T00:00:03.000Z";
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-fresh-chat-during-steer-replay"),
          threadId: freshThreadId,
          projectId: asProjectId("project-1"),
          title: "Fresh chat",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
          interactionMode: "default",
          runtimeMode: "full-access",
          branch: null,
          worktreePath: null,
          createdAt,
        }),
      );
      const freshTurn = harness.observeNextProviderTurn(freshMessageId, {
        threadId: freshThreadId,
      });
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-fresh-turn-during-steer-replay"),
          threadId: freshThreadId,
          message: {
            messageId: freshMessageId,
            role: "user",
            text: "Fresh user input",
            attachments: [],
          },
          interactionMode: "default",
          runtimeMode: "full-access",
          createdAt,
        }),
      );
      await freshTurn.waitForRunning();
      expect(harness.steerTurn).not.toHaveBeenCalled();
    } finally {
      await Effect.runPromise(releaseReplay);
      await started.catch(() => undefined);
      readSpy.mockRestore();
    }

    await waitFor(() => harness.steerTurn.mock.calls.length === 1);
    expect(harness.steerTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId,
      expectedTurnId,
      messageId,
    });
    expect(harness.sendTurn).toHaveBeenCalledTimes(1);
    await waitFor(async () => {
      const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
      return (
        thread?.activities.some(
          (activity) =>
            activity.kind === "provider.turn.steer.accepted" &&
            (activity.payload as Readonly<Record<string, unknown>> | undefined)?.messageId ===
              messageId,
        ) === true
      );
    });
    expect(await harness.getUnsettledCodexSteerIntentEvents()).toEqual([]);
  });

  it("fails closed while a provider mutation is attempted but its receipt is unresolved", async () => {
    const harness = await createHarness({ liveSteer: "supported" });
    const threadId = ThreadId.make("thread-1");
    const expectedTurnId = asTurnId("turn-provider-io-crash-window");
    const messageId = asMessageId("message-provider-io-crash-window");
    await harness.setRunningCodexTurn(expectedTurnId, "2026-01-01T00:00:01.000Z");
    const steerAck = Effect.runSync(
      Deferred.make<{ readonly threadId: ThreadId; readonly turnId: TurnId }>(),
    );
    harness.steerTurn.mockImplementationOnce(() => Deferred.await(steerAck));

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.steer",
        commandId: CommandId.make("cmd-provider-io-crash-window"),
        threadId,
        message: {
          messageId,
          role: "user",
          text: "deliver no more than once",
          attachments: [],
        },
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );

    await waitFor(() => harness.steerTurn.mock.calls.length === 1);
    const threadDuringProviderIo = await harness.readThreadDetail(threadId);
    expect(
      threadDuringProviderIo?.activities.find(
        (activity) =>
          activity.kind === "provider.turn.steer.delivery-attempted" &&
          (activity.payload as Readonly<Record<string, unknown>> | undefined)?.messageId ===
            messageId,
      ),
    ).toMatchObject({
      turnId: expectedTurnId,
      payload: {
        provider: "codex",
        intentSequence: expect.any(Number),
        delivery: "live-steer",
        deliveryState: "attempted",
        reason: "live-steer",
        expectedTurnId,
      },
    });
    // This is the exact crash window: provider I/O is in flight and no
    // acceptance receipt exists. A fresh reactor query must not blindly replay
    // an attempted mutation whose external outcome is now ambiguous.
    expect(await harness.getUnsettledCodexSteerIntentEvents()).toEqual([]);

    await Effect.runPromise(Deferred.succeed(steerAck, { threadId, turnId: expectedTurnId }));
    await waitFor(async () => {
      const thread = await harness.readThreadDetail(threadId);
      return (
        thread?.activities.some((activity) => activity.kind === "provider.turn.steer.accepted") ===
        true
      );
    });
  });

  it("honors Stop committed while the delivery-attempt marker is waiting to persist", async () => {
    const markerDispatchStarted = Effect.runSync(Deferred.make<void>());
    const releaseMarkerDispatch = Effect.runSync(Deferred.make<void>());
    const harness = await createHarness({
      liveSteer: "supported",
      beforeCodexSteerDeliveryAttemptDispatch: Effect.gen(function* () {
        yield* Deferred.succeed(markerDispatchStarted, undefined);
        yield* Deferred.await(releaseMarkerDispatch);
      }),
    });
    const threadId = ThreadId.make("thread-1");
    const expectedTurnId = asTurnId("turn-stop-before-attempt-marker");
    const messageId = asMessageId("message-stop-before-attempt-marker");
    await harness.setRunningCodexTurn(expectedTurnId, "2026-01-01T00:00:01.000Z");

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.steer",
        commandId: CommandId.make("cmd-steer-before-deferred-attempt-marker"),
        threadId,
        message: {
          messageId,
          role: "user",
          text: "do not deliver after Stop",
          attachments: [],
        },
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );
    await Effect.runPromise(Deferred.await(markerDispatchStarted));

    // The provider worker is paused immediately before the attempt append.
    // Stop commits directly through the engine, then the marker is allowed to
    // persist. The post-marker fence must observe Stop and skip provider I/O.
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.interrupt",
        commandId: CommandId.make("cmd-stop-before-deferred-attempt-marker"),
        threadId,
        turnId: expectedTurnId,
        createdAt: "2026-01-01T00:00:03.000Z",
      }),
    );
    await Effect.runPromise(Deferred.succeed(releaseMarkerDispatch, undefined));

    await waitFor(async () => {
      const thread = await harness.readThreadDetail(threadId);
      return (
        thread?.activities.some(
          (activity) =>
            activity.kind === "provider.turn.steer.failed" &&
            (activity.payload as Readonly<Record<string, unknown>> | undefined)?.messageId ===
              messageId,
        ) === true
      );
    });
    expect(harness.steerTurn).not.toHaveBeenCalled();
    expect(harness.sendTurn).not.toHaveBeenCalled();
    const thread = await harness.readThreadDetail(threadId);
    expect(
      thread?.activities.find(
        (activity) =>
          activity.kind === "provider.turn.steer.delivery-attempted" &&
          (activity.payload as Readonly<Record<string, unknown>> | undefined)?.messageId ===
            messageId,
      ),
    ).toBeDefined();
  });

  it("queues a crash-before-call steer behind a later Stop intent", async () => {
    const harness = await createHarness({ liveSteer: "supported", startReactor: false });
    const threadId = ThreadId.make("thread-1");
    const expectedTurnId = asTurnId("turn-before-restart-stop");
    const messageId = asMessageId("message-before-restart-stop");
    await harness.setRunningCodexTurn(expectedTurnId, "2026-01-01T00:00:01.000Z");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.steer",
        commandId: CommandId.make("cmd-steer-before-restart-stop"),
        threadId,
        message: {
          messageId,
          role: "user",
          text: "keep queued after Stop",
          attachments: [],
        },
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.interrupt",
        commandId: CommandId.make("cmd-stop-after-persisted-steer"),
        threadId,
        turnId: expectedTurnId,
        createdAt: "2026-01-01T00:00:03.000Z",
      }),
    );

    await harness.startReactor();
    await waitFor(async () => {
      const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
      return (
        thread?.activities.some(
          (activity) =>
            activity.kind === "provider.turn.steer.failed" &&
            (activity.payload as Readonly<Record<string, unknown>> | undefined)?.messageId ===
              messageId,
        ) === true
      );
    });
    expect(harness.steerTurn).not.toHaveBeenCalled();
    expect(harness.sendTurn).not.toHaveBeenCalled();
    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    expect(
      thread?.activities.find(
        (activity) =>
          activity.kind === "provider.turn.steer.failed" &&
          (activity.payload as Readonly<Record<string, unknown>> | undefined)?.messageId ===
            messageId,
      ),
    ).toMatchObject({ payload: { recoveryBarrier: "turn-interrupt-requested" } });
  });

  it("queues a crash-before-call steer behind a later session stop", async () => {
    const harness = await createHarness({ liveSteer: "supported", startReactor: false });
    const threadId = ThreadId.make("thread-1");
    const expectedTurnId = asTurnId("turn-before-session-stop");
    const messageId = asMessageId("message-before-session-stop");
    await harness.setRunningCodexTurn(expectedTurnId, "2026-01-01T00:00:01.000Z");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.steer",
        commandId: CommandId.make("cmd-steer-before-session-stop"),
        threadId,
        message: {
          messageId,
          role: "user",
          text: "keep queued after session stop",
          attachments: [],
        },
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.stop",
        commandId: CommandId.make("cmd-session-stop-after-persisted-steer"),
        threadId,
        createdAt: "2026-01-01T00:00:03.000Z",
      }),
    );

    await harness.startReactor();
    await waitFor(async () => {
      const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
      return (
        thread?.activities.some(
          (activity) =>
            activity.kind === "provider.turn.steer.failed" &&
            (activity.payload as Readonly<Record<string, unknown>> | undefined)?.messageId ===
              messageId,
        ) === true
      );
    });
    expect(harness.steerTurn).not.toHaveBeenCalled();
    expect(harness.sendTurn).not.toHaveBeenCalled();
    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    expect(
      thread?.activities.find(
        (activity) =>
          activity.kind === "provider.turn.steer.failed" &&
          (activity.payload as Readonly<Record<string, unknown>> | undefined)?.messageId ===
            messageId,
      ),
    ).toMatchObject({ payload: { recoveryBarrier: "session-stop-requested" } });
  });

  it("does not redirect a crash-before-call T1 steer into a materialized T2", async () => {
    const harness = await createHarness({ liveSteer: "supported", startReactor: false });
    const threadId = ThreadId.make("thread-1");
    const expectedTurnId = asTurnId("turn-before-newer-t2");
    const newerTurnId = asTurnId("turn-newer-t2");
    const messageId = asMessageId("message-before-newer-t2");
    await harness.setRunningCodexTurn(expectedTurnId, "2026-01-01T00:00:01.000Z");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.steer",
        commandId: CommandId.make("cmd-steer-before-newer-t2"),
        threadId,
        message: {
          messageId,
          role: "user",
          text: "never inject into T2",
          attachments: [],
        },
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );
    await harness.setRunningCodexTurn(newerTurnId, "2026-01-01T00:00:03.000Z");

    await harness.startReactor();
    await waitFor(async () => {
      const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
      return (
        thread?.activities.some(
          (activity) =>
            activity.kind === "provider.turn.steer.failed" &&
            (activity.payload as Readonly<Record<string, unknown>> | undefined)?.messageId ===
              messageId,
        ) === true
      );
    });
    expect(harness.steerTurn).not.toHaveBeenCalled();
    expect(harness.sendTurn).not.toHaveBeenCalled();
    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    expect(
      thread?.activities.find(
        (activity) =>
          activity.kind === "provider.turn.steer.failed" &&
          (activity.payload as Readonly<Record<string, unknown>> | undefined)?.messageId ===
            messageId,
      ),
    ).toMatchObject({ payload: { recoveryBarrier: "newer-turn-active" } });
  });

  it("does not let a delayed steer ACK replace a newer active turn", async () => {
    let acceptedBarrier: ProjectionAcceptedCodexSteerCandidate | undefined;
    const harness = await createHarness({
      liveSteer: "supported",
      getCodexSteerAcceptanceEvidence: (input) => {
        if (input?.exactAcceptedBarrier !== undefined) {
          acceptedBarrier = input.exactAcceptedBarrier;
        }
        return Effect.succeed([]);
      },
    });
    const threadId = ThreadId.make("thread-1");
    const firstTurnId = asTurnId("turn-1");
    const newerTurnId = asTurnId("turn-2");
    const startedAt = "2026-01-01T00:00:01.000Z";
    const newerAt = "2026-01-01T00:00:03.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-start-before-delayed-steer-ack"),
        threadId,
        message: {
          messageId: asMessageId("user-start-before-delayed-steer-ack"),
          role: "user",
          text: "begin",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: startedAt,
      }),
    );
    await waitFor(async () => {
      const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
      return thread?.session?.activeTurnId === firstTurnId;
    });

    const runtimeSession = harness.runtimeSessions.find((entry) => entry.threadId === threadId);
    expect(runtimeSession).toBeDefined();
    harness.runtimeSessions.splice(0, harness.runtimeSessions.length, {
      ...runtimeSession!,
      status: "running",
      activeTurnId: firstTurnId,
      updatedAt: startedAt,
    });

    const steerAck = Effect.runSync(
      Deferred.make<{ readonly threadId: ThreadId; readonly turnId: TurnId }>(),
    );
    harness.steerTurn.mockImplementationOnce(() => Deferred.await(steerAck));
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.steer",
        commandId: CommandId.make("cmd-delayed-steer-ack"),
        threadId,
        message: {
          messageId: asMessageId("user-delayed-steer-ack"),
          role: "user",
          text: "change course",
          attachments: [],
        },
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );
    await waitFor(() => harness.steerTurn.mock.calls.length === 1);

    harness.runtimeSessions.splice(0, harness.runtimeSessions.length, {
      ...runtimeSession!,
      status: "running",
      activeTurnId: newerTurnId,
      updatedAt: newerAt,
    });
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-newer-session-before-steer-ack"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "full-access",
          activeTurnId: newerTurnId,
          lastError: null,
          updatedAt: newerAt,
        },
        createdAt: newerAt,
      }),
    );
    await Effect.runPromise(Deferred.succeed(steerAck, { threadId, turnId: firstTurnId }));

    await waitFor(async () => {
      const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
      return (
        thread?.activities.some((activity) => activity.kind === "provider.turn.steer.accepted") ===
        true
      );
    });
    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    expect(thread?.session).toMatchObject({
      status: "running",
      activeTurnId: newerTurnId,
    });
    expect(acceptedBarrier?.intentCreatedAt).toBe("2026-01-01T00:00:02.000Z");
    expect(acceptedBarrier?.acceptedAt).not.toBe(acceptedBarrier?.intentCreatedAt);
    expect(acceptedBarrier?.eventSequence).toBeGreaterThan(acceptedBarrier?.intentSequence ?? 0);
  });

  it("does not let a send marker overwrite a runtime-only newer turn", async () => {
    const harness = await createHarness({ liveSteer: "supported" });
    const threadId = ThreadId.make("thread-1");
    const firstTurnId = asTurnId("turn-1");
    const newerTurnId = asTurnId("turn-runtime-only-newer");
    const startedAt = "2026-01-01T00:00:01.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-start-before-runtime-only-newer"),
        threadId,
        message: {
          messageId: asMessageId("user-start-before-runtime-only-newer"),
          role: "user",
          text: "begin",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: startedAt,
      }),
    );
    await waitFor(async () => {
      const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
      return thread?.session?.activeTurnId === firstTurnId;
    });

    const runtimeSession = harness.runtimeSessions.find((entry) => entry.threadId === threadId);
    expect(runtimeSession).toBeDefined();
    harness.runtimeSessions.splice(0, harness.runtimeSessions.length, {
      ...runtimeSession!,
      status: "running",
      activeTurnId: firstTurnId,
      updatedAt: startedAt,
    });

    const steerAck = Effect.runSync(
      Deferred.make<{ readonly threadId: ThreadId; readonly turnId: TurnId }>(),
    );
    harness.steerTurn.mockImplementationOnce(() => Deferred.await(steerAck));
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.steer",
        commandId: CommandId.make("cmd-runtime-only-newer-steer"),
        threadId,
        message: {
          messageId: asMessageId("user-runtime-only-newer-steer"),
          role: "user",
          text: "change course",
          attachments: [],
        },
        createdAt: "2026-01-01T00:00:03.000Z",
      }),
    );
    await waitFor(() => harness.steerTurn.mock.calls.length === 1);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-ready-before-runtime-only-newer-ack"),
        threadId,
        session: {
          threadId,
          status: "ready",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: "2026-01-01T00:00:02.000Z",
        },
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );

    harness.listSessions.mockImplementationOnce(() =>
      Effect.sync(() => {
        const firstTurnSnapshot = [...harness.runtimeSessions];
        harness.runtimeSessions.splice(0, harness.runtimeSessions.length, {
          ...runtimeSession!,
          status: "running",
          activeTurnId: newerTurnId,
          updatedAt: "2026-01-01T00:00:04.000Z",
        });
        return firstTurnSnapshot;
      }),
    );
    await Effect.runPromise(Deferred.succeed(steerAck, { threadId, turnId: firstTurnId }));

    await waitFor(async () => {
      const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
      return (
        thread?.activities.some((activity) => activity.kind === "provider.turn.steer.accepted") ===
        true
      );
    });
    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    expect(thread?.session).toMatchObject({ status: "ready", activeTurnId: null });
    expect(harness.runtimeSessions[0]?.activeTurnId).toBe(newerTurnId);
  });

  it("does not recover a terminal steer while a detached durable owner still runs it", async () => {
    const threadId = ThreadId.make("thread-1");
    const staleTurnId = asTurnId("turn-owned-by-detached-recovery-runtime");
    const messageId = asMessageId("message-owned-by-detached-recovery-runtime");
    const harness = await createHarness({
      liveSteer: "supported",
      getCodexSteerAcceptanceEvidence: () =>
        Effect.succeed([
          {
            threadId,
            acceptedTurnId: staleTurnId,
            intentSequence: 1,
            clientCorrelationId: null,
            messageId,
            messageTurnId: staleTurnId,
            messageText: "do not duplicate detached work",
            messageAttachments: [],
            acceptedAt: "2026-01-01T00:00:02.000Z",
            turnState: "completed",
            turnCompletedAt: "2026-01-01T00:00:03.000Z",
            processingObserved: false,
            recoveryObserved: false,
            interruptRequested: false,
            sessionStopRequested: false,
          },
        ]),
    });
    harness.durableProviderBindings.push({
      threadId,
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      status: "running",
      runtimeMode: "full-access",
      runtimePayload: { activeTurnId: staleTurnId, ...liveDurableRuntimeOwnerPayload() },
      resumeCursor: { opaque: "resume-detached-terminal-recovery" },
      lastSeenAt: "2026-01-01T00:00:03.000Z",
    });

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.steer",
        commandId: CommandId.make("server:terminal-recovery-detached-owner"),
        threadId,
        message: {
          messageId,
          role: "user",
          text: "do not duplicate detached work",
          attachments: [],
        },
        terminalRecovery: { staleTurnId, intentSequence: 1 },
        createdAt: "2026-01-01T00:00:04.000Z",
      }),
    );
    await harness.drain();

    expect(harness.sendTurn).not.toHaveBeenCalled();
    expect(harness.steerTurn).not.toHaveBeenCalled();
  });

  it.each(["local-missing", "local-malformed", "durable-missing", "durable-malformed"] as const)(
    "fails closed for %s running ownership without an exact active turn",
    async (variant) => {
      const threadId = ThreadId.make("thread-1");
      const staleTurnId = asTurnId(`turn-unresolved-${variant}`);
      const messageId = asMessageId(`message-unresolved-${variant}`);
      const harness = await createHarness({
        liveSteer: "supported",
        getCodexSteerAcceptanceEvidence: () =>
          Effect.succeed([
            {
              threadId,
              acceptedTurnId: staleTurnId,
              intentSequence: 1,
              clientCorrelationId: null,
              messageId,
              messageTurnId: staleTurnId,
              messageText: "do not duplicate unresolved live ownership",
              messageAttachments: [],
              acceptedAt: "2026-01-01T00:00:02.000Z",
              turnState: "completed",
              turnCompletedAt: "2026-01-01T00:00:03.000Z",
              processingObserved: false,
              recoveryObserved: false,
              interruptRequested: false,
              sessionStopRequested: false,
            },
          ]),
      });

      if (variant.startsWith("local")) {
        harness.runtimeSessions.push({
          provider: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          status: "running",
          runtimeMode: "full-access",
          threadId,
          ...(variant === "local-malformed" ? { activeTurnId: "" as TurnId } : {}),
          resumeCursor: { opaque: `resume-${variant}` },
          createdAt: "2026-01-01T00:00:01.000Z",
          updatedAt: "2026-01-01T00:00:03.000Z",
        });
      } else {
        harness.durableProviderBindings.push({
          threadId,
          provider: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          status: "running",
          runtimeMode: "full-access",
          runtimePayload: {
            ...liveDurableRuntimeOwnerPayload(),
            ...(variant === "durable-malformed" ? { activeTurnId: 42 } : {}),
          },
          resumeCursor: { opaque: `resume-${variant}` },
          lastSeenAt: "2026-01-01T00:00:03.000Z",
        });
      }

      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.steer",
          commandId: CommandId.make(`server:terminal-recovery-${variant}`),
          threadId,
          message: {
            messageId,
            role: "user",
            text: "do not duplicate unresolved live ownership",
            attachments: [],
          },
          terminalRecovery: { staleTurnId, intentSequence: 1 },
          createdAt: "2026-01-01T00:00:04.000Z",
        }),
      );
      await harness.drain();

      expect(harness.sendTurn).not.toHaveBeenCalled();
      expect(harness.steerTurn).not.toHaveBeenCalled();
    },
  );

  it.each(["local session list", "durable ownership"] as const)(
    "fails closed when the %s read fails during terminal recovery",
    async (failedRead) => {
      const threadId = ThreadId.make("thread-1");
      const staleTurnId = asTurnId(`turn-${failedRead.replaceAll(" ", "-")}-failure`);
      const messageId = asMessageId(`message-${failedRead.replaceAll(" ", "-")}-failure`);
      const harness = await createHarness({
        liveSteer: "supported",
        getCodexSteerAcceptanceEvidence: () =>
          Effect.succeed([
            {
              threadId,
              acceptedTurnId: staleTurnId,
              intentSequence: 1,
              clientCorrelationId: null,
              messageId,
              messageTurnId: staleTurnId,
              messageText: "do not recover through an unknown liveness boundary",
              messageAttachments: [],
              acceptedAt: "2026-01-01T00:00:02.000Z",
              turnState: "completed",
              turnCompletedAt: "2026-01-01T00:00:03.000Z",
              processingObserved: false,
              recoveryObserved: false,
              interruptRequested: false,
              sessionStopRequested: false,
            },
          ]),
      });
      if (failedRead === "local session list") {
        harness.listSessions.mockImplementation(() =>
          Effect.die(new Error("simulated local session read failure")),
        );
      } else {
        harness.getBinding.mockImplementation(() =>
          Effect.die(new Error("simulated durable ownership read failure")),
        );
      }

      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.steer",
          commandId: CommandId.make(`server:terminal-recovery-${failedRead.replaceAll(" ", "-")}`),
          threadId,
          message: {
            messageId,
            role: "user",
            text: "do not recover through an unknown liveness boundary",
            attachments: [],
          },
          terminalRecovery: { staleTurnId, intentSequence: 1 },
          createdAt: "2026-01-01T00:00:04.000Z",
        }),
      );
      await harness.drain();

      expect(harness.sendTurn).not.toHaveBeenCalled();
      expect(harness.steerTurn).not.toHaveBeenCalled();
    },
  );

  it("selects the exact same-tuple acceptance generation before guarded recovery", async () => {
    const threadId = ThreadId.make("thread-1");
    const staleTurnId = asTurnId("turn-terminal-before-guarded-recovery");
    const newerTurnId = asTurnId("turn-newer-before-guarded-recovery");
    const messageId = asMessageId("user-guarded-terminal-recovery-race");
    const harness = await createHarness({
      liveSteer: "supported",
      getCodexSteerAcceptanceEvidence: () =>
        Effect.succeed([
          // The provider may reuse the same MessageId and turn tuple across a
          // retry. An older recovery receipt must not suppress the newer
          // accepted generation selected by terminalRecovery.intentSequence.
          {
            threadId,
            acceptedTurnId: staleTurnId,
            intentSequence: 1,
            clientCorrelationId: null,
            messageId,
            messageTurnId: staleTurnId,
            messageText: "recover me safely",
            messageAttachments: [],
            acceptedAt: "2026-01-01T00:00:01.000Z",
            turnState: "completed",
            turnCompletedAt: "2026-01-01T00:00:03.000Z",
            processingObserved: false,
            recoveryObserved: true,
            interruptRequested: false,
            sessionStopRequested: false,
          },
          {
            threadId,
            acceptedTurnId: staleTurnId,
            intentSequence: 2,
            clientCorrelationId: null,
            messageId,
            messageTurnId: staleTurnId,
            messageText: "recover me safely",
            messageAttachments: [],
            acceptedAt: "2026-01-01T00:00:02.000Z",
            turnState: "completed",
            turnCompletedAt: "2026-01-01T00:00:03.000Z",
            processingObserved: false,
            recoveryObserved: false,
            interruptRequested: false,
            sessionStopRequested: false,
          },
        ]),
    });
    harness.sendTurn.mockImplementationOnce(() =>
      Effect.fail(
        new ProviderAdapterRequestError({
          provider: "codex",
          method: "thread.turn.start",
          detail: `Cannot start a new Codex turn while active turn '${newerTurnId}' is running.`,
        }),
      ),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.steer",
        commandId: CommandId.make("server:guarded-terminal-recovery-race"),
        threadId,
        message: {
          messageId,
          role: "user",
          text: "recover me safely",
          attachments: [],
        },
        terminalRecovery: { staleTurnId, intentSequence: 2 },
        createdAt: "2026-01-01T00:00:04.000Z",
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await waitFor(async () => {
      const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
      return (
        thread?.activities.some((activity) => activity.kind === "provider.turn.steer.failed") ===
        true
      );
    });
    expect(harness.steerTurn).not.toHaveBeenCalled();
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId,
      messageId,
      allowActiveTurnSteerFallback: false,
    });
    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    const threadDetail = await harness.readThreadDetail(threadId);
    expect(
      threadDetail?.activities.find(
        (activity) =>
          activity.kind === "provider.turn.steer.delivery-attempted" &&
          (activity.payload as Readonly<Record<string, unknown>> | undefined)?.messageId ===
            messageId,
      ),
    ).toMatchObject({
      turnId: staleTurnId,
      payload: {
        provider: "codex",
        intentSequence: expect.any(Number),
        delivery: "next-turn",
        deliveryState: "attempted",
        reason: "turn-start-after-terminal-unprocessed-steer",
        staleTurnId,
      },
    });
    expect(thread?.activities.at(-1)).toMatchObject({
      kind: "provider.turn.steer.failed",
      payload: {
        messageId,
        retryableFollowUp: true,
        recoveryBarrier: "newer-turn-active",
      },
      turnId: staleTurnId,
    });
  });

  it("fails closed when guarded terminal recovery has no trusted acceptance evidence", async () => {
    const harness = await createHarness({ liveSteer: "supported" });
    const threadId = ThreadId.make("thread-1");

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.steer",
        commandId: CommandId.make("server:guarded-terminal-recovery-without-evidence"),
        threadId,
        message: {
          messageId: asMessageId("user-terminal-recovery-without-evidence"),
          role: "user",
          text: "do not replay without evidence",
          attachments: [],
        },
        terminalRecovery: {
          staleTurnId: asTurnId("turn-without-trusted-evidence"),
          intentSequence: 1,
        },
        createdAt: "2026-01-01T00:00:04.000Z",
      }),
    );

    await waitFor(async () => {
      const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
      return (
        thread?.messages.some(
          (message) => message.id === asMessageId("user-terminal-recovery-without-evidence"),
        ) === true
      );
    });
    await harness.drain();

    expect(harness.sendTurn).not.toHaveBeenCalled();
    expect(harness.steerTurn).not.toHaveBeenCalled();
  });

  it("routes Codex steer while the active turn is running even when assistant text is closed", async () => {
    const harness = await createHarness({ liveSteer: "supported" });
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = ThreadId.make("thread-1");
    const activeTurnId = asTurnId("turn-closed-assistant");

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-late-steer"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "full-access",
          activeTurnId,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.message.assistant.complete",
        commandId: CommandId.make("cmd-assistant-complete-late-steer"),
        threadId,
        messageId: asMessageId("assistant-closed"),
        turnId: activeTurnId,
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.steer",
        commandId: CommandId.make("cmd-turn-steer-closed-assistant"),
        threadId,
        message: {
          messageId: asMessageId("user-message-late-steer"),
          role: "user",
          text: "new request after closed assistant output",
          attachments: [],
        },
        createdAt: now,
      }),
    );

    await waitFor(() => harness.steerTurn.mock.calls.length === 1);
    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    expect(thread?.messages.some((message) => message.id === "user-message-late-steer")).toBe(true);
    expect(harness.steerTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId,
      expectedTurnId: activeTurnId,
      messageId: asMessageId("user-message-late-steer"),
      input: "new request after closed assistant output",
    });
  });

  it("carries the exact converted Claude steer intent into its actual new root input", async () => {
    const harness = await createHarness({
      liveSteer: "supported",
      threadModelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-fable-5-1",
      },
    });
    const threadId = ThreadId.make("thread-1");
    const messageId = asMessageId("claude-root-ready-follow-up");
    const nextTurn = harness.observeNextProviderTurn(messageId, { opening: true });
    // No active root exists. The real decider converts this same durable
    // message into a normal start; the ACK identifies that committed intent.
    const receipt = await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.steer",
        commandId: CommandId.make("claude-root-ready-steer"),
        threadId,
        message: {
          messageId,
          role: "user",
          text: "continue while background work remains",
          attachments: [],
        },
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );
    const turn = await nextTurn.waitForRunning();
    const committed = await Effect.runPromise(
      harness.engine.readEvents(receipt.sequence - 1, 1).pipe(Stream.runHead),
    );
    expect(Option.getOrUndefined(committed)).toMatchObject({
      type: "thread.turn-start-requested",
      sequence: receipt.sequence,
      payload: { threadId, messageId },
    });
    expect(harness.sendTurn).toHaveBeenCalledTimes(1);
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId,
      messageId,
      intentSequence: receipt.sequence,
      input: "continue while background work remains",
    });
    expect(harness.steerTurn).not.toHaveBeenCalled();
    expect((await harness.readThreadDetail(threadId))?.session?.activeTurnId).toBe(turn.turnId);
    // Provider acceptance is not native consumption; no synthesized processing
    // activity may settle this input until the adapter observes its exact UUID.
    expect(
      (await harness.readThreadDetail(threadId))?.activities.some(
        (activity) =>
          activity.kind === "task.progress" &&
          String((activity.payload as Record<string, unknown> | undefined)?.taskId).startsWith(
            "claude-turn-steer-processing:",
          ),
      ),
    ).toBe(false);
  });

  for (const input of [
    {
      name: "Claude direct prose",
      driver: "claudeAgent",
      failure: new ProviderAdapterRequestError({
        provider: "claudeAgent",
        method: "turn/steer",
        detail: "no active turn to steer",
      }),
    },
    {
      name: "Claude daemon prose",
      driver: "claudeAgent",
      failure: toRemoteRequestError(
        "steerTurn",
        new ProviderDaemonRpcResponseError(
          "ProviderAdapterRequestError",
          "ProviderAdapterRequestError: Provider adapter request failed (claudeAgent) for turn/steer: no active turn to steer",
        ),
      ),
    },
    {
      name: "Claude owner with Codex-looking typed envelope",
      driver: "claudeAgent",
      failure: toRemoteRequestError(
        "steerTurn",
        new ProviderDaemonRpcResponseError(
          "ProviderAdapterRequestError",
          "ProviderAdapterRequestError: Provider adapter request failed (codex) for turn/steer: no active turn to steer",
        ),
      ),
    },
    {
      name: "Codex owner with untyped transport prose",
      driver: "codex",
      failure: toRemoteRequestError(
        "steerTurn",
        new Error(
          "Provider adapter request failed (codex) for turn/steer: no active turn to steer",
        ),
      ),
    },
    {
      name: "Codex owner with wrong RPC tag and canonical-looking prefix",
      driver: "codex",
      failure: toRemoteRequestError(
        "steerTurn",
        new ProviderDaemonRpcResponseError(
          "Error",
          "ProviderAdapterRequestError: Provider adapter request failed (codex) for turn/steer: no active turn to steer",
        ),
      ),
    },
  ] as const)
    it(`does not replay an unqualified no-active-turn failure (${input.name})`, async () => {
      const account = ProviderInstanceId.make(input.driver);
      const harness = await createHarness({
        liveSteer: "supported",
        threadModelSelection: {
          instanceId: account,
          model: input.driver === "codex" ? "gpt-5-codex" : "claude-fable-5-1",
        },
      });
      const threadId = ThreadId.make("thread-1");
      const messageId = asMessageId("claude-no-active-prose");
      const activeTurnId = asTurnId("claude-owned-active-root");
      harness.steerTurn.mockImplementationOnce(() => Effect.fail(input.failure));
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("claude-prose-session"),
          threadId,
          session: {
            threadId,
            status: "running",
            providerName: input.driver,
            providerInstanceId: account,
            runtimeMode: "full-access",
            activeTurnId,
            lastError: null,
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
          createdAt: "2026-01-01T00:00:00.000Z",
        }),
      );
      const receipt = await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.steer",
          commandId: CommandId.make("claude-prose-steer"),
          threadId,
          message: {
            messageId,
            role: "user",
            text: "preserve this input without uncertain replay",
            attachments: [],
          },
          createdAt: "2026-01-01T00:00:01.000Z",
        }),
      );
      await waitFor(
        async () =>
          (await harness.readThreadDetail(threadId))?.activities.some(
            (activity) =>
              (activity.kind === "provider.turn.steer.failed" &&
                (activity.payload as Record<string, unknown> | undefined)?.messageId ===
                  messageId) ||
              (activity.kind === "runtime.warning" &&
                (activity.payload as Record<string, unknown> | undefined)?.recovery ===
                  "turn-start-after-no-active-turn"),
          ) === true,
      );
      await harness.drain();
      const thread = await harness.readThreadDetail(threadId);
      expect(harness.steerTurn).toHaveBeenCalledTimes(1);
      expect(harness.sendTurn).not.toHaveBeenCalled();
      expect(thread?.messages.find((message) => message.id === messageId)?.text).toBe(
        "preserve this input without uncertain replay",
      );
      expect(
        thread?.activities.find((activity) => activity.kind === "provider.turn.steer.failed"),
      ).toMatchObject({
        turnId: activeTurnId,
        payload: { messageId, intentSequence: receipt.sequence },
      });
      expect(
        thread?.activities.some(
          (activity) =>
            (activity.payload as Record<string, unknown> | undefined)?.recovery ===
            "turn-start-after-no-active-turn",
        ),
      ).toBe(false);
    });

  it("retries a Codex no-active-turn steer race as the next turn", async () => {
    const harness = await createHarness({ liveSteer: "supported" });
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = ThreadId.make("thread-1");
    const staleTurnId = asTurnId("turn-stale");
    const messageId = asMessageId("user-message-stale-steer");
    const nextTurn = harness.observeNextProviderTurn(messageId);
    harness.steerTurn.mockImplementationOnce(() =>
      Effect.fail(
        toRemoteRequestError(
          "steerTurn",
          new ProviderDaemonRpcResponseError(
            "ProviderAdapterRequestError",
            "ProviderAdapterRequestError: Provider adapter request failed (codex) for turn/steer: no active turn to steer",
          ),
        ),
      ),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-stale-steer"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "full-access",
          activeTurnId: staleTurnId,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.steer",
        commandId: CommandId.make("cmd-turn-steer-stale"),
        threadId,
        message: {
          messageId,
          role: "user",
          text: "continue after the stale active turn",
          attachments: [],
        },
        createdAt: now,
      }),
    );

    await waitFor(() => harness.steerTurn.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await nextTurn.waitForRunning();

    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId,
      input: "continue after the stale active turn",
    });

    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    expect(
      thread?.activities.some((activity) => activity.kind === "provider.turn.steer.failed"),
    ).toBe(false);
    expect(
      thread?.activities.find((activity) => activity.kind === "runtime.warning"),
    ).toMatchObject({
      summary: "Steer retried as next turn",
      payload: {
        recovery: "turn-start-after-no-active-turn",
        messageId,
        staleTurnId,
      },
      turnId: staleTurnId,
    });
    await waitFor(async () => {
      const updatedThread = (await harness.readModel()).threads.find(
        (entry) => entry.id === threadId,
      );
      return (
        updatedThread?.session?.status === "running" &&
        updatedThread.session.activeTurnId === "turn-1" &&
        updatedThread.latestTurn?.turnId === "turn-1" &&
        updatedThread.latestTurn.state === "running"
      );
    });
    // Running projection and the message-bound delivery receipt are separate
    // durable writes. Observe this exact receipt before asserting its fields;
    // neither the provider mock call nor the running marker completes it.
    await waitFor(
      async () =>
        (await harness.readThreadDetail(threadId))?.activities.some(
          (activity) =>
            activity.kind === "provider.turn.steer.delivered" &&
            (activity.payload as Readonly<Record<string, unknown>> | undefined)?.messageId ===
              messageId,
        ) === true,
    );
    const deliveredThread = await harness.readThreadDetail(threadId);
    expect(
      deliveredThread?.activities.find(
        (activity) =>
          activity.kind === "provider.turn.steer.delivered" &&
          (activity.payload as Readonly<Record<string, unknown>> | undefined)?.messageId ===
            messageId,
      ),
    ).toMatchObject({
      turnId: asTurnId("turn-1"),
      payload: {
        provider: "codex",
        deliveredTurnId: asTurnId("turn-1"),
        delivery: "next-turn",
        reason: "turn-start-after-provider-no-active-turn",
      },
    });
    expect(await harness.getUnsettledCodexSteerIntentEvents()).toEqual([]);
  });

  describe("completed Codex root with running subagents", () => {
    const threadId = ThreadId.make("thread-1");
    const rootTurnId = asTurnId("turn-completed-root-subagents-running");
    const providerThreadId = "native-thread-completed-root-subagents-running";
    const messageId = asMessageId("message-after-root-completion");
    const text = "preserve this exact saved input after the root finishes";

    async function createRootCompletionRace(input?: {
      readonly beforeCodexSteerDeliveryAttemptDispatch?: Effect.Effect<void>;
      readonly beforeCodexRootReplacementDispatch?: Effect.Effect<void>;
      readonly changeRecoveryState?: (harness: Awaited<ReturnType<typeof createHarness>>) => void;
    }) {
      const harness = await createHarness({
        liveSteer: "supported",
        ...(input?.beforeCodexSteerDeliveryAttemptDispatch !== undefined
          ? {
              beforeCodexSteerDeliveryAttemptDispatch:
                input.beforeCodexSteerDeliveryAttemptDispatch,
            }
          : {}),
        ...(input?.beforeCodexRootReplacementDispatch !== undefined
          ? { beforeCodexRootReplacementDispatch: input.beforeCodexRootReplacementDispatch }
          : {}),
      });
      await harness.setRunningCodexTurn(rootTurnId, "2026-01-01T00:00:01.000Z");
      harness.runtimeSessions[0] = {
        ...harness.runtimeSessions[0]!,
        cwd: "/tmp/provider-project",
        model: "gpt-5-codex",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
      };
      harness.durableProviderBindings.push({
        threadId,
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        status: "running",
        runtimeMode: "full-access",
        runtimePayload: { activeTurnId: rootTurnId, ...liveDurableRuntimeOwnerPayload() },
        resumeCursor: { threadId: providerThreadId },
        lastSeenAt: "2026-01-01T00:00:03.000Z",
      });
      harness.steerTurn.mockImplementationOnce(() =>
        Effect.gen(function* () {
          const current = harness.runtimeSessions[0]!;
          // The root completes between admission and turn/steer. The adapter
          // keeps the aggregate running id for its live children, but exposes
          // exact root-completion evidence in the next fresh inventory read.
          harness.runtimeSessions[0] = {
            ...current,
            resumeCursor: { threadId: providerThreadId },
            codexRootTurnCompletion: {
              turnId: rootTurnId,
              providerThreadId,
              observedAt: "2026-01-01T00:00:03.000Z",
            },
          };
          input?.changeRecoveryState?.(harness);
          return yield* Effect.fail(
            toRemoteRequestError(
              "steerTurn",
              new ProviderDaemonRpcResponseError(
                "ProviderAdapterRequestError",
                "ProviderAdapterRequestError: Provider adapter request failed (codex) for turn/steer: no active turn to steer",
              ),
            ),
          );
        }),
      );
      const dispatchSteer = (commandId = "cmd-steer-after-root-completion") =>
        Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.turn.steer",
            commandId: CommandId.make(commandId),
            threadId,
            message: { messageId, role: "user", text, attachments: [] },
            createdAt: "2026-01-01T00:00:02.000Z",
          }),
        );
      const waitForRecoveryOutcome = () =>
        waitFor(async () => {
          const thread = await harness.readThreadDetail(threadId);
          return (
            thread?.activities.some(
              (activity) =>
                activity.kind === "provider.turn.steer.delivered" ||
                activity.kind === "provider.turn.steer.failed",
            ) === true
          );
        });
      return { ...harness, dispatchSteer, waitForRecoveryOutcome };
    }

    it("delivers the original steer once as a new root despite aggregate durable running state", async () => {
      const harness = await createRootCompletionRace();
      const nextTurnId = asTurnId("turn-next-root");
      harness.sendTurn.mockImplementationOnce(() =>
        Effect.sync(() => {
          expect(harness.runtimeSessions[0]).toMatchObject({
            status: "running",
            activeTurnId: rootTurnId,
          });
          const { codexRootTurnCompletion: _completion, ...session } = harness.runtimeSessions[0]!;
          harness.runtimeSessions[0] = { ...session, activeTurnId: nextTurnId };
          return { threadId, turnId: nextTurnId };
        }),
      );
      await harness.dispatchSteer();
      await harness.waitForRecoveryOutcome();
      await harness.drain();

      expect(harness.steerTurn).toHaveBeenCalledTimes(1);
      expect(harness.sendTurn).toHaveBeenCalledTimes(1);
      expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
        threadId,
        messageId,
        input: text,
        allowActiveTurnSteerFallback: false,
        expectedCompletedRootTurnId: rootTurnId,
      });
      const thread = await harness.readThreadDetail(threadId);
      expect(thread?.session).toMatchObject({ status: "running", activeTurnId: nextTurnId });
      expect(
        thread?.activities.filter((activity) => activity.kind === "provider.turn.steer.delivered"),
      ).toHaveLength(1);
      expect(
        thread?.activities.some((activity) => activity.kind === "provider.turn.steer.failed"),
      ).toBe(false);
      expect(await harness.getUnsettledCodexSteerIntentEvents()).toEqual([]);
    });

    it("preserves aggregate running projection before the replacement root is submitted", async () => {
      const releaseMarker = Effect.runSync(Deferred.make<void>());
      let attemptedMarkers = 0;
      const harness = await createRootCompletionRace({
        beforeCodexSteerDeliveryAttemptDispatch: Effect.gen(function* () {
          attemptedMarkers += 1;
          if (attemptedMarkers === 2) yield* Deferred.await(releaseMarker);
        }),
      });
      await harness.dispatchSteer();
      await waitFor(() => attemptedMarkers === 2);

      // Subagents still own aggregate work throughout recovery. A synthetic
      // ready/null-active projection would temporarily hide Stop and expose
      // idle-only controls before the provider accepts a replacement root.
      expect(harness.sendTurn).not.toHaveBeenCalled();
      const thread = await harness.readThreadDetail(threadId);
      expect(thread?.session).toMatchObject({ status: "running", activeTurnId: rootTurnId });
      const events = await Effect.runPromise(harness.engine.readEvents(0).pipe(Stream.runCollect));
      expect(
        events.some(
          (event) =>
            event.type === "thread.session-set" &&
            event.payload.threadId === threadId &&
            event.payload.session?.status === "ready",
        ),
      ).toBe(false);

      await Effect.runPromise(Deferred.succeed(releaseMarker, undefined));
      await harness.waitForRecoveryOutcome();
      await harness.drain();
    });

    it("admits a new user-authorized retry of the same message after a rejected next-root send", async () => {
      const harness = await createRootCompletionRace();
      harness.sendTurn.mockImplementationOnce(() =>
        Effect.fail(
          new ProviderAdapterRequestError({
            provider: "codex",
            method: "turn/start",
            detail: "simulated explicit provider rejection before accepting input",
          }),
        ),
      );
      const firstIntent = await harness.dispatchSteer();
      await harness.waitForRecoveryOutcome();
      await harness.drain();
      expect(harness.sendTurn).toHaveBeenCalledTimes(1);

      // A new command id creates new durable user authorization while keeping
      // the immutable message id and content. The prior in-memory recovery
      // cache entry must not consume this distinct intent generation.
      const nextTurnId = asTurnId("turn-retried-next-root");
      harness.sendTurn.mockImplementationOnce(() =>
        Effect.sync(() => {
          const { codexRootTurnCompletion: _completion, ...session } = harness.runtimeSessions[0]!;
          harness.runtimeSessions[0] = { ...session, activeTurnId: nextTurnId };
          return { threadId, turnId: nextTurnId };
        }),
      );
      const retryIntent = await harness.dispatchSteer("cmd-user-authorized-root-retry");
      expect(retryIntent.sequence).toBeGreaterThan(firstIntent.sequence);
      await waitFor(() => harness.sendTurn.mock.calls.length === 2);
      await waitFor(async () => {
        const thread = await harness.readThreadDetail(threadId);
        return (
          thread?.activities.some(
            (activity) =>
              activity.kind === "provider.turn.steer.delivered" &&
              (activity.payload as Readonly<Record<string, unknown>> | undefined)
                ?.intentSequence === retryIntent.sequence,
          ) === true
        );
      });
      await harness.drain();

      expect(harness.steerTurn).toHaveBeenCalledTimes(1);
      expect(harness.sendTurn.mock.calls[1]?.[0]).toMatchObject({
        threadId,
        messageId,
        input: text,
        expectedCompletedRootTurnId: rootTurnId,
      });
      const thread = await harness.readThreadDetail(threadId);
      expect(thread?.messages.filter((message) => message.id === messageId)).toHaveLength(1);
      expect(thread?.session).toMatchObject({ status: "running", activeTurnId: nextTurnId });
      expect(await harness.getUnsettledCodexSteerIntentEvents()).toEqual([]);
    });

    it.each([
      "newer-projection",
      "newer-provider-turn",
      "missing-inventory",
      "failed-inventory",
      "mismatched-instance",
      "missing-instance",
    ] as const)(
      "preserves newer or unverified projection state after a recovery ACK with %s",
      async (variant) => {
        const harness = await createRootCompletionRace();
        const acknowledgedTurnId = asTurnId("turn-recovery-ack");
        const newerTurnId = asTurnId("turn-newer-than-recovery-ack");
        const ack = Effect.runSync(
          Deferred.make<{ readonly threadId: ThreadId; readonly turnId: TurnId }>(),
        );
        harness.sendTurn.mockImplementationOnce(() => Deferred.await(ack));
        await harness.dispatchSteer();
        await waitFor(() => harness.sendTurn.mock.calls.length === 1);

        const { codexRootTurnCompletion: _completion, ...activeSession } =
          harness.runtimeSessions[0]!;
        if (variant === "newer-projection") {
          await harness.setRunningCodexTurn(newerTurnId, "2026-01-01T00:00:04.000Z");
        }
        // The provider ACK arrives after its final admission check. Only a
        // fresh matching native turn and instance can replace the exact old
        // aggregate root; neither a later root nor unavailable inventory can.
        harness.runtimeSessions[0] = {
          ...activeSession,
          activeTurnId: variant === "newer-provider-turn" ? newerTurnId : acknowledgedTurnId,
        };
        if (variant === "missing-inventory") {
          harness.runtimeSessions.length = 0;
        } else if (variant === "failed-inventory") {
          harness.listSessions.mockImplementation(() =>
            Effect.die(new Error("inventory unavailable after ACK")),
          );
        } else if (variant === "mismatched-instance") {
          harness.runtimeSessions[0] = {
            ...harness.runtimeSessions[0]!,
            providerInstanceId: ProviderInstanceId.make("codex_other"),
          };
        } else if (variant === "missing-instance") {
          const { providerInstanceId: _instance, ...withoutInstance } = harness.runtimeSessions[0]!;
          harness.runtimeSessions[0] = withoutInstance;
        }
        await Effect.runPromise(Deferred.succeed(ack, { threadId, turnId: acknowledgedTurnId }));
        await harness.waitForRecoveryOutcome();
        await harness.drain();

        const thread = await harness.readThreadDetail(threadId);
        expect(thread?.session).toMatchObject({
          status: "running",
          activeTurnId: variant === "newer-projection" ? newerTurnId : rootTurnId,
          providerInstanceId: ProviderInstanceId.make("codex"),
        });
        expect(harness.sendTurn).toHaveBeenCalledTimes(1);
        expect(harness.steerTurn).toHaveBeenCalledTimes(1);
      },
    );

    it.each([
      { phase: "inventory read", barrier: "Stop" },
      { phase: "inventory read", barrier: "newer root" },
      { phase: "guarded session write", barrier: "Stop" },
      { phase: "guarded session write", barrier: "newer root" },
    ] as const)(
      "honors $barrier committed during the post-ACK $phase",
      async ({ phase, barrier }) => {
        const releasePause = Effect.runSync(Deferred.make<void>());
        let pauseReached = false;
        const pause = Effect.gen(function* () {
          pauseReached = true;
          yield* Deferred.await(releasePause);
        });
        const harness = await createRootCompletionRace(
          phase === "guarded session write" ? { beforeCodexRootReplacementDispatch: pause } : {},
        );
        const acknowledgedTurnId = asTurnId("turn-accepted-before-post-ack-race");
        const newerTurnId = asTurnId("turn-started-during-post-ack-race");
        harness.sendTurn.mockImplementationOnce(() =>
          Effect.sync(() => {
            const { codexRootTurnCompletion: _completion, ...session } =
              harness.runtimeSessions[0]!;
            const acceptedSession = { ...session, activeTurnId: acknowledgedTurnId };
            harness.runtimeSessions[0] = acceptedSession;
            if (phase === "inventory read") {
              harness.listSessions.mockImplementationOnce(() =>
                pause.pipe(Effect.as([acceptedSession])),
              );
            }
            return { threadId, turnId: acknowledgedTurnId };
          }),
        );
        await harness.dispatchSteer();
        await waitFor(() => pauseReached);

        // Stop/newer state commits while the recovery worker is suspended after
        // its provider ACK. The inventory response can still describe the ACK
        // turn, and the session write can already have been constructed; neither
        // may overwrite a later durable user-control or projected-turn barrier.
        if (barrier === "Stop") {
          await Effect.runPromise(
            harness.engine.dispatch({
              type: "thread.session.stop",
              commandId: CommandId.make(`cmd-stop-during-post-ack-${phase.replaceAll(" ", "-")}`),
              threadId,
              createdAt: "2026-01-01T00:00:04.000Z",
            }),
          );
          await waitFor(
            async () => (await harness.readThreadDetail(threadId))?.session?.status === "stopped",
          );
        } else {
          await harness.setRunningCodexTurn(newerTurnId, "2026-01-01T00:00:04.000Z");
        }
        await Effect.runPromise(Deferred.succeed(releasePause, undefined));
        await harness.waitForRecoveryOutcome();
        await harness.drain();

        const thread = await harness.readThreadDetail(threadId);
        expect(thread?.session).toMatchObject(
          barrier === "Stop"
            ? { status: "stopped", activeTurnId: null }
            : { status: "running", activeTurnId: newerTurnId },
        );
        expect(harness.sendTurn).toHaveBeenCalledTimes(1);
        expect(harness.steerTurn).toHaveBeenCalledTimes(1);
      },
    );

    it.each([
      "missing-proof",
      "stale-turn-proof",
      "mismatched-native-thread",
      "newer-durable-turn",
      "different-instance",
      "unverified-owner",
      "failed-ownership-read",
    ] as const)("keeps the saved steer queued for %s", async (variant) => {
      const harness = await createRootCompletionRace({
        changeRecoveryState: (currentHarness) => {
          const session = currentHarness.runtimeSessions[0]!;
          const binding = currentHarness.durableProviderBindings[0]!;
          if (variant === "missing-proof") {
            const { codexRootTurnCompletion: _completion, ...withoutCompletion } = session;
            currentHarness.runtimeSessions[0] = withoutCompletion;
          } else if (variant === "stale-turn-proof" || variant === "mismatched-native-thread") {
            currentHarness.runtimeSessions[0] = {
              ...session,
              codexRootTurnCompletion: {
                ...session.codexRootTurnCompletion!,
                ...(variant === "stale-turn-proof"
                  ? { turnId: asTurnId("turn-older-root") }
                  : { providerThreadId: "native-thread-older-root" }),
              },
            };
          } else if (variant === "newer-durable-turn") {
            currentHarness.durableProviderBindings[0] = {
              ...binding,
              runtimePayload: {
                activeTurnId: asTurnId("turn-newer-root"),
                ...liveDurableRuntimeOwnerPayload(),
              },
            };
          } else if (variant === "different-instance") {
            currentHarness.durableProviderBindings[0] = {
              ...binding,
              providerInstanceId: ProviderInstanceId.make("codex_other"),
            };
          } else if (variant === "unverified-owner") {
            currentHarness.durableProviderBindings[0] = {
              ...binding,
              runtimePayload: { activeTurnId: rootTurnId },
            };
          } else {
            currentHarness.getBinding.mockImplementation(() =>
              Effect.die(new Error("ownership unavailable")),
            );
          }
        },
      });
      await harness.dispatchSteer();
      await harness.waitForRecoveryOutcome();
      await harness.drain();

      expect(harness.steerTurn).toHaveBeenCalledTimes(1);
      expect(harness.sendTurn).not.toHaveBeenCalled();
      const thread = await harness.readThreadDetail(threadId);
      expect(
        thread?.messages.some((message) => message.id === messageId && message.text === text),
      ).toBe(true);
      expect(
        thread?.activities.some((activity) => activity.kind === "provider.turn.steer.failed"),
      ).toBe(true);
      expect(
        thread?.activities.some((activity) => activity.kind === "provider.turn.steer.delivered"),
      ).toBe(false);
    });

    it.each(["Stop", "newer turn", "withdrawn root proof"] as const)(
      "honors %s after root proof but before recovery I/O",
      async (barrier) => {
        const releaseMarker = Effect.runSync(Deferred.make<void>());
        let attemptedMarkers = 0;
        const harness = await createRootCompletionRace({
          beforeCodexSteerDeliveryAttemptDispatch: Effect.gen(function* () {
            attemptedMarkers += 1;
            // The first marker authorizes the rejected steer; the second marks
            // its replacement turn/start. Pause only that recovery boundary.
            if (attemptedMarkers === 2) yield* Deferred.await(releaseMarker);
          }),
        });
        await harness.dispatchSteer();
        await waitFor(() => attemptedMarkers === 2);
        if (barrier === "Stop") {
          await Effect.runPromise(
            harness.engine.dispatch({
              type: "thread.turn.interrupt",
              commandId: CommandId.make("cmd-stop-after-root-completion"),
              threadId,
              turnId: rootTurnId,
              createdAt: "2026-01-01T00:00:04.000Z",
            }),
          );
        } else if (barrier === "newer turn") {
          await harness.setRunningCodexTurn(
            asTurnId("turn-newer-root"),
            "2026-01-01T00:00:04.000Z",
          );
        } else {
          const { codexRootTurnCompletion: _completion, ...withoutCompletion } =
            harness.runtimeSessions[0]!;
          harness.runtimeSessions[0] = withoutCompletion;
        }
        await Effect.runPromise(Deferred.succeed(releaseMarker, undefined));
        await harness.waitForRecoveryOutcome();
        await harness.drain();

        expect(harness.steerTurn).toHaveBeenCalledTimes(1);
        expect(harness.sendTurn).not.toHaveBeenCalled();
        const thread = await harness.readThreadDetail(threadId);
        expect(
          thread?.activities.some((activity) => activity.kind === "provider.turn.steer.failed"),
        ).toBe(true);
        expect(
          thread?.activities.some((activity) => activity.kind === "provider.turn.steer.delivered"),
        ).toBe(false);
      },
    );

    it("does not resend after an ambiguous next-root submission outcome", async () => {
      const harness = await createRootCompletionRace();
      harness.sendTurn.mockImplementationOnce(() =>
        Effect.fail(
          new ProviderAdapterRequestError({
            provider: "provider-daemon",
            method: "sendTurn",
            detail: "simulated lost turn/start acknowledgement",
          }),
        ),
      );
      await harness.dispatchSteer();
      await harness.waitForRecoveryOutcome();
      await harness.drain();
      // Repeating the original durable command is idempotent even when the
      // provider may have accepted it before the acknowledgement was lost.
      await harness.dispatchSteer();
      await harness.drain();

      expect(harness.steerTurn).toHaveBeenCalledTimes(1);
      expect(harness.sendTurn).toHaveBeenCalledTimes(1);
      const thread = await harness.readThreadDetail(threadId);
      expect(
        thread?.activities.some((activity) => activity.kind === "provider.turn.steer.failed"),
      ).toBe(true);
      expect(
        thread?.activities.some((activity) => activity.kind === "provider.turn.steer.delivered"),
      ).toBe(false);
      expect(await harness.getUnsettledCodexSteerIntentEvents()).toEqual([]);
    });
  });

  it("treats stale steer commands on inactive sessions as the next turn", async () => {
    const harness = await createHarness({ liveSteer: "supported" });
    const now = "2026-01-01T00:00:00.000Z";
    const stoppedThreadId = ThreadId.make("thread-stopped-stale-steer");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-create-stopped-stale-steer-thread"),
        threadId: stoppedThreadId,
        projectId: asProjectId("project-1"),
        title: "Stopped stale steer",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        branch: null,
        worktreePath: null,
        createdAt: now,
      }),
    );

    const scenarios = [
      {
        name: "ready session",
        threadId: ThreadId.make("thread-1"),
        status: "ready" as const,
        input: "this should become the next turn",
      },
      {
        name: "starting session without an active turn id",
        threadId: ThreadId.make("thread-1"),
        status: "starting" as const,
        input: "preserve this while the first turn materializes",
      },
      {
        name: "stopped session after restart",
        threadId: stoppedThreadId,
        status: "stopped" as const,
        input: "restart this conversation after app recovery",
      },
    ];

    for (const [index, scenario] of scenarios.entries()) {
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make(`cmd-session-set-${scenario.status}-for-stale-steer`),
          threadId: scenario.threadId,
          session: {
            threadId: scenario.threadId,
            status: scenario.status,
            providerName: "codex",
            providerInstanceId: ProviderInstanceId.make("codex"),
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
          createdAt: now,
        }),
      );

      const nextTurn = harness.observeNextProviderTurn(
        asMessageId(`user-message-${scenario.status}-steer`),
        { threadId: scenario.threadId },
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.steer",
          commandId: CommandId.make(`cmd-turn-steer-${scenario.status}-session`),
          threadId: scenario.threadId,
          message: {
            messageId: asMessageId(`user-message-${scenario.status}-steer`),
            role: "user",
            text: scenario.input,
            attachments: [],
          },
          createdAt: now,
        }),
      );

      await waitFor(() => harness.sendTurn.mock.calls.length === index + 1);
      await nextTurn.waitForRunning();
      expect(harness.sendTurn.mock.calls[index]?.[0], scenario.name).toMatchObject({
        threadId: scenario.threadId,
        input: scenario.input,
      });
      const thread = (await harness.readModel()).threads.find(
        (entry) => entry.id === scenario.threadId,
      );
      expect(
        thread?.activities.some((activity) => activity.kind === "provider.turn.steer.failed"),
        scenario.name,
      ).toBe(false);
    }
    expect(harness.steerTurn.mock.calls.length).toBe(0);
  });

  it("persists restart-safe queue truth when next-turn steer delivery fails", async () => {
    const harness = await createHarness({ liveSteer: "supported" });
    const threadId = ThreadId.make("thread-1");
    const messageId = asMessageId("message-next-turn-delivery-failed");
    const staleTurnId = asTurnId("turn-next-turn-delivery-failed");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-running-next-turn-delivery-failed"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "full-access",
          activeTurnId: staleTurnId,
          lastError: null,
          updatedAt: "2026-01-01T00:00:01.000Z",
        },
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );
    harness.steerTurn.mockImplementationOnce(() =>
      Effect.fail(
        toRemoteRequestError(
          "steerTurn",
          new ProviderDaemonRpcResponseError(
            "ProviderAdapterRequestError",
            "ProviderAdapterRequestError: Provider adapter request failed (codex) for turn/steer: no active turn to steer",
          ),
        ),
      ),
    );
    harness.sendTurn.mockImplementationOnce(() =>
      Effect.fail(
        new ProviderAdapterRequestError({
          provider: "codex",
          method: "thread.turn.start",
          detail: "simulated provider transport failure",
        }),
      ),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.steer",
        commandId: CommandId.make("cmd-next-turn-delivery-failed"),
        threadId,
        message: {
          messageId,
          role: "user",
          text: "keep this queued across restart",
          attachments: [],
        },
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );

    await waitFor(async () => {
      const thread = await harness.readThreadDetail(threadId);
      return (
        thread?.activities.some(
          (activity) =>
            activity.kind === "provider.turn.steer.failed" &&
            (activity.payload as Readonly<Record<string, unknown>> | undefined)?.messageId ===
              messageId,
        ) === true
      );
    });
    const thread = await harness.readThreadDetail(threadId);
    expect(
      thread?.activities.find(
        (activity) =>
          activity.kind === "provider.turn.steer.failed" &&
          (activity.payload as Readonly<Record<string, unknown>> | undefined)?.messageId ===
            messageId,
      ),
    ).toMatchObject({
      payload: {
        provider: "codex",
        intentSequence: expect.any(Number),
        retryableFollowUp: true,
        delivery: "next-turn",
        deliveryState: "queued",
        recoveryBarrier: "next-turn-delivery-failed",
        reason: "turn-start-after-provider-no-active-turn",
      },
      turnId: staleTurnId,
    });
    expect(
      thread?.activities.some((activity) => activity.kind === "provider.turn.steer.delivered"),
    ).toBe(false);
    expect(await harness.getUnsettledCodexSteerIntentEvents()).toEqual([]);
  });

  it("spells out Codex review steer rejection as a retryable queued follow-up", async () => {
    const harness = await createHarness({ liveSteer: "supported" });
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = ThreadId.make("thread-1");
    const activeTurnId = asTurnId("turn-review");
    harness.steerTurn.mockImplementation(() =>
      Effect.fail(
        new ProviderAdapterRequestError({
          provider: ProviderDriverKind.make("codex"),
          method: "turn/steer",
          detail: "cannot steer a review turn",
          cause: {
            code: -32600,
            errorMessage: "cannot steer a review turn",
            data: {
              message: "cannot steer a review turn",
              codexErrorInfo: {
                activeTurnNotSteerable: {
                  turnKind: "review",
                },
              },
              additionalDetails: null,
            },
          },
        }),
      ),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-review-steer"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "full-access",
          activeTurnId,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    const steerReceipt = await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.steer",
        commandId: CommandId.make("cmd-turn-steer-review"),
        threadId,
        message: {
          messageId: asMessageId("user-message-review-steer"),
          role: "user",
          text: "apply after review",
          attachments: [],
        },
        createdAt: now,
      }),
    );

    await waitFor(async () => {
      const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
      return (
        thread?.activities.some(
          (activity) =>
            activity.kind === "provider.turn.steer.failed" &&
            activity.payload !== null &&
            typeof activity.payload === "object" &&
            "retryableFollowUp" in activity.payload,
        ) ?? false
      );
    });

    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    const failure = thread?.activities.find(
      (activity) => activity.kind === "provider.turn.steer.failed",
    );
    expect(failure?.payload).toMatchObject({
      messageId: "user-message-review-steer",
      intentSequence: steerReceipt.sequence,
      retryableFollowUp: true,
      retryAfter: "active-turn",
      codexNonSteerableTurnKind: "review",
    });
    expect(encodeJsonString(failure?.payload)).toContain("review active turn");
  });

  it("requeues a rejected Grok interjection instead of exposing the extension error", async () => {
    const harness = await createHarness({
      liveSteer: "supported",
      threadModelSelection: {
        instanceId: ProviderInstanceId.make("grok"),
        model: "grok-4.6",
      },
    });
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = ThreadId.make("thread-1");
    const activeTurnId = asTurnId("turn-grok-interject");
    const messageId = asMessageId("user-message-grok-interject");
    harness.steerTurn.mockImplementation(() =>
      Effect.fail(
        new ProviderAdapterRequestError({
          provider: "provider-daemon",
          method: "steerTurn",
          detail:
            "Provider adapter request failed (grok) for x.ai/interject: The ACP provider rejected 'x.ai/interject'.",
        }),
      ),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-grok-interject"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "grok",
          providerInstanceId: ProviderInstanceId.make("grok"),
          runtimeMode: "full-access",
          activeTurnId,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.steer",
        commandId: CommandId.make("cmd-turn-steer-grok-interject"),
        threadId,
        message: {
          messageId,
          role: "user",
          text: "wrap it up quickly",
          attachments: [],
        },
        createdAt: now,
      }),
    );

    await waitFor(async () => {
      const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
      return (
        thread?.activities.some(
          (activity) =>
            activity.kind === "provider.turn.steer.failed" &&
            activity.payload !== null &&
            typeof activity.payload === "object" &&
            "retryableFollowUp" in activity.payload,
        ) ?? false
      );
    });

    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    const queued = thread?.activities.find(
      (activity) => activity.kind === "provider.turn.steer.failed",
    );
    expect(queued).toMatchObject({
      summary: "Provider steer queued",
      payload: {
        detail:
          "Cafe Code preserved this follow-up for automatic delivery after the active turn is ready.",
        messageId,
        retryableFollowUp: true,
        retryAfter: "active-turn",
      },
    });
    expect(encodeJsonString(queued?.payload)).not.toContain("x.ai/interject");
  });

  for (const wrapped of [false, true])
    it(`queues changed Axiom web consent with its exact account and value (${wrapped ? "daemon" : "direct"})`, async () => {
      const harness = await createHarness({
        liveSteer: "supported",
        providerInstances: {
          [ProviderInstanceId.make("axiom")]: { driver: ProviderDriverKind.make("axiom") },
        },
        threadModelSelection: {
          instanceId: ProviderInstanceId.make("axiom"),
          model: "native-model",
        },
      });
      const now = "2026-01-01T00:00:00.000Z";
      const threadId = ThreadId.make("thread-1");
      const activeTurnId = asTurnId("turn-grok-interject");
      const messageId = asMessageId("user-message-grok-interject");
      harness.steerTurn.mockImplementation(() =>
        Effect.fail(
          new ProviderAdapterRequestError({
            provider: wrapped ? "provider-daemon" : "axiom",
            method: wrapped ? "steerTurn" : "_axiom/turn/steer",
            detail: wrapped
              ? "Provider adapter request failed (axiom) for _axiom/turn/steer: Axiom web consent changed; deliver as a new turn."
              : "Axiom web consent changed; deliver as a new turn.",
          }),
        ),
      );

      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("cmd-session-set-grok-interject"),
          threadId,
          session: {
            threadId,
            status: "running",
            providerName: "axiom",
            providerInstanceId: ProviderInstanceId.make("axiom"),
            runtimeMode: "full-access",
            activeTurnId,
            lastError: null,
            updatedAt: now,
          },
          createdAt: now,
        }),
      );

      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.steer",
          axiomWebEnabled: true,
          axiomMcpRevision: 7,
          commandId: CommandId.make("cmd-turn-steer-grok-interject"),
          threadId,
          message: {
            messageId,
            role: "user",
            text: "wrap it up quickly",
            attachments: [],
          },
          createdAt: now,
        }),
      );

      await waitFor(async () => {
        const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
        return (
          thread?.activities.some(
            (activity) =>
              activity.kind === "provider.turn.steer.failed" &&
              activity.payload !== null &&
              typeof activity.payload === "object" &&
              "retryableFollowUp" in activity.payload,
          ) ?? false
        );
      });

      const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
      const queued = thread?.activities.find(
        (activity) => activity.kind === "provider.turn.steer.failed",
      );
      expect(queued).toMatchObject({
        summary: "Provider steer queued",
        payload: {
          detail:
            "Cafe Code preserved this follow-up for automatic delivery after the active turn is ready.",
          messageId,
          retryableFollowUp: true,
          retryAfter: "active-turn",
          axiomWebConsent: { instanceId: "axiom", enabled: true },
          axiomMcpSelection: { instanceId: "axiom", revision: 7 },
        },
      });
      expect(harness.steerTurn.mock.calls[0]?.[0]).toMatchObject({
        axiomWebEnabled: true,
        axiomMcpRevision: 7,
      });
      expect(encodeJsonString(queued?.payload)).not.toContain("_axiom/turn/steer");
    });

  it("does not route steer requests to providers without live steering support", async () => {
    const harness = await createHarness({ liveSteer: "unsupported" });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-steer-unsupported"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "full-access",
          activeTurnId: asTurnId("turn-1"),
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.steer",
        commandId: CommandId.make("cmd-turn-steer-unsupported"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-steer-unsupported"),
          role: "user",
          text: "adjust course",
          attachments: [],
        },
        createdAt: now,
      }),
    );

    await harness.drain();
    expect(harness.sendTurn.mock.calls.length).toBe(0);
    expect(harness.steerTurn.mock.calls.length).toBe(0);
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.activities.at(-1)).toMatchObject({
      kind: "provider.turn.steer.failed",
      payload: {
        detail:
          "Cafe Code preserved this follow-up for automatic delivery after the active turn is ready.",
        messageId: "user-message-steer-unsupported",
        retryableFollowUp: true,
        retryAfter: "active-turn",
      },
    });
  });

  it("starts a fresh session when only projected session state exists", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-stale"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "ready",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-stale"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-stale"),
          role: "user",
          text: "resume codex",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5-codex",
      },
      runtimeMode: "full-access",
    });
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
    });
  });

  it("rejects active runtime sessions that are missing provider instance ids", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-missing-instance"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "ready",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );
    harness.runtimeSessions.push({
      provider: ProviderDriverKind.make("codex"),
      status: "ready",
      runtimeMode: "full-access",
      threadId: ThreadId.make("thread-1"),
      cwd: "/tmp/provider-project",
      resumeCursor: { opaque: "resume-without-instance" },
      createdAt: now,
      updatedAt: now,
    });

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-missing-instance"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-missing-instance"),
          role: "user",
          text: "resume codex",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await waitFor(async () => {
      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      return (
        thread?.activities.some((activity) => activity.kind === "provider.turn.start.failed") ??
        false
      );
    });

    expect(harness.startSession.mock.calls.length).toBe(0);
    expect(harness.sendTurn.mock.calls.length).toBe(0);
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(
      thread?.activities.find((activity) => activity.kind === "provider.turn.start.failed"),
    ).toMatchObject({
      payload: {
        detail: expect.stringContaining("without a provider instance id"),
      },
    });
    // The failed attempt must be newer than its original intent; otherwise
    // queued initialization events can erase the visible rejection.
    expect(Date.parse(thread!.session!.updatedAt)).toBeGreaterThan(Date.parse(now));
  });

  it("reacts to thread.approval.respond by forwarding provider approval response", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-for-approval"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "running",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.approval.respond",
        commandId: CommandId.make("cmd-approval-respond"),
        threadId: ThreadId.make("thread-1"),
        requestId: asApprovalRequestId("approval-request-1"),
        decision: "accept",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.respondToRequest.mock.calls.length === 1);
    expect(harness.respondToRequest.mock.calls[0]?.[0]).toEqual({
      threadId: "thread-1",
      requestId: "approval-request-1",
      decision: "accept",
    });
  });

  it("reacts to thread.user-input.respond by forwarding structured user input answers", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-for-user-input"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "running",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.user-input.respond",
        commandId: CommandId.make("cmd-user-input-respond"),
        threadId: ThreadId.make("thread-1"),
        requestId: asApprovalRequestId("user-input-request-1"),
        answers: {
          sandbox_mode: "workspace-write",
        },
        createdAt: now,
      }),
    );

    await waitFor(() => harness.respondToUserInput.mock.calls.length === 1);
    expect(harness.respondToUserInput.mock.calls[0]?.[0]).toEqual({
      threadId: "thread-1",
      requestId: "user-input-request-1",
      answers: {
        sandbox_mode: "workspace-write",
      },
    });
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.user-input.respond",
        commandId: CommandId.make("cmd-user-input-explicit-unanswered"),
        threadId: ThreadId.make("thread-1"),
        requestId: asApprovalRequestId("user-input-request-2"),
        answers: { "Answered?": "Yes" },
        unanswered: { "Later?": "skipped", "Other?": "dismissed" },
        createdAt: now,
      }),
    );
    await waitFor(() => harness.respondToUserInput.mock.calls.length === 2);
    expect(harness.respondToUserInput.mock.calls[1]?.[0]).toEqual({
      threadId: "thread-1",
      requestId: "user-input-request-2",
      answers: { "Answered?": "Yes" },
      unanswered: { "Later?": "skipped", "Other?": "dismissed" },
    });
  });

  it.for([
    "native-first",
    "ack-first",
    "cancelled",
    "automatic",
    "different-answer",
    "different-disposition",
    "replaced",
    "owner-retired",
    "rejected",
  ] as const)(
    "joins MCP question ownership and canonical settlement: %s",
    async (outcome, context) => {
      const reply = Promise.withResolvers<void>();
      let entered = false;
      const retire = () => reply.resolve();
      // The fixture owns its held fake-native operation before acquiring the
      // reactor. Hard timeout must release it before shared harness teardown.
      context.signal.addEventListener("abort", retire, { once: true });
      onTestFinished(() => {
        retire();
        context.signal.removeEventListener("abort", retire);
      });
      try {
        const harness = await createHarness();
        const now = "2026-01-01T00:00:00.000Z";
        harness.respondToUserInput.mockImplementation(() =>
          Effect.promise(() => {
            entered = true;
            return reply.promise;
          }).pipe(
            Effect.andThen(
              outcome !== "rejected"
                ? Effect.void
                : Effect.fail(
                    new ProviderAdapterRequestError({
                      provider: ProviderDriverKind.make("codex"),
                      method: "item/tool/respondToUserInput",
                      detail: "The fake native response was rejected.",
                    }),
                  ),
            ),
          ),
        );
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("mcp-notice-session"),
            threadId: ThreadId.make("thread-1"),
            session: {
              threadId: ThreadId.make("thread-1"),
              status: "running",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: now,
            },
            createdAt: now,
          }),
        );
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.activity.append",
            commandId: CommandId.make("mcp-notice-request"),
            threadId: ThreadId.make("thread-1"),
            activity: {
              id: EventId.make("mcp-notice-request-activity"),
              tone: "info",
              kind: "user-input.requested",
              summary: "User input requested",
              turnId: null,
              createdAt: now,
              payload: {
                requestId: "mcp-notice-request-id",
                supportsUnanswered: true,
                questions: [
                  { id: "answer", header: "Answer", question: "Answer this?", options: [] },
                  { id: "skip", header: "Skip", question: "Skip this?", options: [] },
                  { id: "clear", header: "Clear", question: "Clear this?", options: [] },
                ],
              },
            },
            createdAt: now,
          }),
        );
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.mcp-user-input.respond",
            commandId: CommandId.make("mcp-notice-reply"),
            threadId: ThreadId.make("thread-1"),
            requestId: asApprovalRequestId("mcp-notice-request-id"),
            expectedRequestCreatedAt: now,
            answers: { answer: "Private answer text" },
            unanswered: { skip: "skipped", clear: "dismissed" },
            action: "answered",
            noticeMessageId: MessageId.make("mcp-notice-primary"),
            createdAt: now,
          }),
        );
        await waitFor(() => entered);
        const pending = (await harness.readModel()).threads.find(
          (entry) => entry.id === "thread-1",
        )!;
        expect(
          pending.activities.some((activity) => activity.kind === "mcp.question.resolved"),
        ).toBe(false);
        if (outcome === "replaced") {
          const original = pending.activities.find(
            (activity) => activity.kind === "user-input.requested",
          )!;
          await Effect.runPromise(
            harness.engine.dispatch({
              type: "thread.activity.append",
              commandId: CommandId.make("mcp-notice-replaced"),
              threadId: ThreadId.make("thread-1"),
              createdAt: now,
              activity: {
                ...original,
                id: EventId.make("mcp-notice-new-incarnation"),
                payload: {
                  ...(original.payload as Record<string, unknown>),
                  questions: [
                    {
                      id: "answer",
                      header: "Replacement",
                      question: "A new question?",
                      options: [],
                    },
                  ],
                },
              },
            }),
          );
        }
        if (outcome === "owner-retired") {
          await Effect.runPromise(
            harness.engine.dispatch({
              type: "thread.session.set",
              commandId: CommandId.make("mcp-notice-new-owner"),
              threadId: ThreadId.make("thread-1"),
              createdAt: now,
              session: {
                ...pending.session!,
                subagentRuntimeId: SubagentRuntimeId.make("3155d875-4ac5-4911-9b56-73c2ccf0eaa8"),
              },
            }),
          );
        }
        const settle = () =>
          Effect.runPromise(
            harness.engine.dispatch({
              type: "thread.activity.append",
              commandId: CommandId.make("mcp-notice-native-settlement"),
              threadId: ThreadId.make("thread-1"),
              activity: {
                id: EventId.make("mcp-notice-native-settlement"),
                tone: "info",
                kind: "user-input.resolved",
                summary: "Native question settled",
                turnId: null,
                createdAt: now,
                payload: {
                  requestId: "mcp-notice-request-id",
                  answers:
                    outcome === "cancelled"
                      ? {}
                      : {
                          answer:
                            outcome === "different-answer"
                              ? "Another caller's answer"
                              : "Private answer text",
                        },
                  ...(outcome === "automatic" ? { autoResolved: true } : {}),
                  ...(outcome === "cancelled"
                    ? { cancelled: true }
                    : {
                        unanswered:
                          outcome === "different-disposition"
                            ? { skip: "dismissed", clear: "skipped" }
                            : { skip: "skipped", clear: "dismissed" },
                      }),
                },
              },
              createdAt: now,
            }),
          );
        if (outcome !== "ack-first" && outcome !== "rejected") {
          await settle();
          expect(
            (await harness.readModel()).threads
              .find((entry) => entry.id === "thread-1")!
              .activities.some((activity) => activity.kind === "mcp.question.resolved"),
          ).toBe(false);
        }
        retire();
        // A later command on the same serial reactor proves the response
        // handler has returned. It does not substitute a mock invocation for
        // native callback resolution, which is supplied separately above/below.
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.user-input.snooze",
            commandId: CommandId.make("mcp-notice-drain"),
            threadId: ThreadId.make("thread-1"),
            requestId: asApprovalRequestId("mcp-notice-request-id"),
            createdAt: now,
          }),
        );
        await waitFor(() => harness.snoozeUserInput.mock.calls.length === 1);
        if (outcome === "ack-first") {
          expect(
            (await harness.readModel()).threads
              .find((entry) => entry.id === "thread-1")!
              .activities.some((activity) => activity.kind === "mcp.question.resolved"),
          ).toBe(false);
          await settle();
        }
        const succeeds = outcome === "native-first" || outcome === "ack-first";
        await waitFor(async () => {
          const thread = (await harness.readModel()).threads.find(
            (entry) => entry.id === "thread-1",
          )!;
          return succeeds
            ? thread.activities.filter((activity) => activity.kind === "mcp.question.resolved")
                .length === 3
            : outcome !== "rejected" ||
                thread.activities.some(
                  (activity) => activity.kind === "provider.user-input.respond.failed",
                );
        });
        const thread = (await harness.readModel()).threads.find(
          (entry) => entry.id === "thread-1",
        )!;
        const notices = thread.activities.filter(
          (activity) => activity.kind === "mcp.question.resolved",
        );
        if (succeeds) {
          expect(notices.map((activity) => activity.payload)).toEqual([
            {
              version: 2,
              source: "mcp",
              action: "answered",
              questionCount: 1,
              items: [
                {
                  question: { id: "answer", header: "Answer", question: "Answer this?" },
                  answer: "Private answer text",
                },
              ],
            },
            {
              version: 2,
              source: "mcp",
              action: "skipped",
              questionCount: 1,
              items: [
                {
                  question: { id: "skip", header: "Skip", question: "Skip this?" },
                  disposition: "skipped",
                },
              ],
            },
            {
              version: 2,
              source: "mcp",
              action: "cleared",
              questionCount: 1,
              items: [
                {
                  question: { id: "clear", header: "Clear", question: "Clear this?" },
                  disposition: "dismissed",
                },
              ],
            },
          ]);
        } else {
          expect(notices).toEqual([]);
          expect(
            thread.activities.some((activity) => activity.kind === "user-input.requested"),
          ).toBe(true);
          expect(
            thread.activities.some((activity) => activity.kind === "user-input.resolved"),
          ).toBe(outcome !== "rejected");
        }
      } finally {
        retire();
      }
    },
  );

  it("reacts to thread.user-input.snooze without resolving the request", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-for-user-input-snooze"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "running",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.user-input.snooze",
        commandId: CommandId.make("cmd-user-input-snooze"),
        threadId: ThreadId.make("thread-1"),
        requestId: asApprovalRequestId("user-input-request-1"),
        createdAt: now,
      }),
    );

    await waitFor(() => harness.snoozeUserInput.mock.calls.length === 1);
    expect(harness.snoozeUserInput.mock.calls[0]?.[0]).toEqual({
      threadId: "thread-1",
      requestId: "user-input-request-1",
    });
    expect(harness.respondToUserInput).not.toHaveBeenCalled();
  });

  it("surfaces stale provider approval request failures without faking approval resolution", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    harness.respondToRequest.mockImplementation(() =>
      Effect.fail(
        new ProviderAdapterRequestError({
          provider: ProviderDriverKind.make("codex"),
          method: "session/request_permission",
          detail: "Unknown pending permission request: approval-request-1",
        }),
      ),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-for-approval-error"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "running",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make("cmd-approval-requested"),
        threadId: ThreadId.make("thread-1"),
        activity: {
          id: EventId.make("activity-approval-requested"),
          tone: "approval",
          kind: "approval.requested",
          summary: "Command approval requested",
          payload: {
            requestId: "approval-request-1",
            requestKind: "command",
          },
          turnId: null,
          createdAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.approval.respond",
        commandId: CommandId.make("cmd-approval-respond-stale"),
        threadId: ThreadId.make("thread-1"),
        requestId: asApprovalRequestId("approval-request-1"),
        decision: "acceptForSession",
        createdAt: now,
      }),
    );

    await waitFor(async () => {
      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      if (!thread) return false;
      return thread.activities.some(
        (activity) => activity.kind === "provider.approval.respond.failed",
      );
    });

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread).toBeDefined();

    const failureActivity = thread?.activities.find(
      (activity) => activity.kind === "provider.approval.respond.failed",
    );
    expect(failureActivity).toBeDefined();
    expect(failureActivity?.payload).toMatchObject({
      requestId: "approval-request-1",
      detail: expect.stringContaining("Stale pending approval request: approval-request-1"),
    });

    const resolvedActivity = thread?.activities.find(
      (activity) =>
        activity.kind === "approval.resolved" &&
        typeof activity.payload === "object" &&
        activity.payload !== null &&
        (activity.payload as Record<string, unknown>).requestId === "approval-request-1",
    );
    expect(resolvedActivity).toBeUndefined();
  });

  it("surfaces stale provider user-input failures without faking user-input resolution", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    harness.respondToUserInput.mockImplementation(() =>
      Effect.fail(
        new ProviderAdapterRequestError({
          provider: ProviderDriverKind.make("claudeAgent"),
          method: "item/tool/respondToUserInput",
          detail: "Unknown pending user-input request: user-input-request-1",
        }),
      ),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-for-user-input-error"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "running",
          providerName: "claudeAgent",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make("cmd-user-input-requested"),
        threadId: ThreadId.make("thread-1"),
        activity: {
          id: EventId.make("activity-user-input-requested"),
          tone: "info",
          kind: "user-input.requested",
          summary: "User input requested",
          payload: {
            requestId: "user-input-request-1",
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
          turnId: null,
          createdAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.user-input.respond",
        commandId: CommandId.make("cmd-user-input-respond-stale"),
        threadId: ThreadId.make("thread-1"),
        requestId: asApprovalRequestId("user-input-request-1"),
        answers: {
          sandbox_mode: "workspace-write",
        },
        createdAt: now,
      }),
    );

    await waitFor(async () => {
      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      if (!thread) return false;
      return thread.activities.some(
        (activity) => activity.kind === "provider.user-input.respond.failed",
      );
    });

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread).toBeDefined();

    const failureActivity = thread?.activities.find(
      (activity) => activity.kind === "provider.user-input.respond.failed",
    );
    expect(failureActivity).toBeDefined();
    expect(failureActivity?.payload).toMatchObject({
      requestId: "user-input-request-1",
      detail: expect.stringContaining("Stale pending user-input request: user-input-request-1"),
    });

    const resolvedActivity = thread?.activities.find(
      (activity) =>
        activity.kind === "user-input.resolved" &&
        typeof activity.payload === "object" &&
        activity.payload !== null &&
        (activity.payload as Record<string, unknown>).requestId === "user-input-request-1",
    );
    expect(resolvedActivity).toBeUndefined();
  });

  it("reacts to thread.session.stop by stopping provider session and clearing thread session state", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-for-stop"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "ready",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex_work"),
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.stop",
        commandId: CommandId.make("cmd-session-stop"),
        threadId: ThreadId.make("thread-1"),
        createdAt: now,
      }),
    );

    await waitFor(() => harness.stopSession.mock.calls.length === 1);
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.session).not.toBeNull();
    expect(thread?.session?.status).toBe("stopped");
    expect(thread?.session?.threadId).toBe("thread-1");
    expect(thread?.session?.providerInstanceId).toBe(ProviderInstanceId.make("codex_work"));
    expect(thread?.session?.activeTurnId).toBeNull();
  });

  it("does not reopen a fast-settled Gemini turn back to running when sendTurn resolves after completion", async () => {
    const geminiInstanceId = ProviderInstanceId.make("gemini");
    const threadId = ThreadId.make("thread-1");
    const turnId = TurnId.make("gemini-fast-turn");
    const harness = await createHarness({
      threadModelSelection: {
        instanceId: geminiInstanceId,
        model: "gemini-4-neon",
      },
      liveSteer: "supported",
    });
    const now = "2030-01-01T00:00:00.000Z";
    const completedAt = "2030-01-01T00:00:01.000Z";
    const settledInSendTurn = Effect.runSync(Deferred.make<void>());

    harness.startSession.mockImplementationOnce((_, input) =>
      Effect.sync(() => {
        const session = {
          provider: ProviderDriverKind.make("gemini"),
          providerInstanceId: geminiInstanceId,
          status: "ready" as const,
          threadId: input.threadId,
          runtimeMode: input.runtimeMode,
          interactionMode: "gemini-bypass" as const,
          model: "gemini-4-neon",
          cwd: input.cwd ?? "/tmp/workspace",
          createdAt: now,
          updatedAt: now,
        };
        const existingIndex = harness.runtimeSessions.findIndex(
          (entry) => entry.threadId === input.threadId,
        );
        if (existingIndex >= 0) {
          harness.runtimeSessions.splice(existingIndex, 1, session);
        } else {
          harness.runtimeSessions.push(session);
        }
        return session;
      }),
    );

    harness.sendTurn.mockImplementationOnce((input) =>
      Effect.gen(function* () {
        // Simulate Gemini emitting turn.started and turn.completed and settling
        // its live session to ready before the sendTurn ACK returns.
        const settledSession = {
          provider: ProviderDriverKind.make("gemini"),
          providerInstanceId: geminiInstanceId,
          status: "ready" as const,
          threadId: input.threadId,
          runtimeMode: "full-access" as const,
          interactionMode: "gemini-bypass" as const,
          model: "gemini-4-neon",
          cwd: "/tmp/workspace",
          createdAt: now,
          updatedAt: completedAt,
        };
        const existingIndex = harness.runtimeSessions.findIndex(
          (entry) => entry.threadId === input.threadId,
        );
        if (existingIndex >= 0) {
          harness.runtimeSessions.splice(existingIndex, 1, settledSession);
        } else {
          harness.runtimeSessions.push(settledSession);
        }
        yield* harness.engine
          .dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("cmd-gemini-fast-started"),
            threadId: input.threadId,
            session: {
              threadId: input.threadId,
              status: "running",
              providerName: "gemini",
              providerInstanceId: geminiInstanceId,
              runtimeMode: "full-access",
              activeTurnId: turnId,
              lastError: null,
              updatedAt: now,
            },
            createdAt: now,
          })
          .pipe(Effect.orDie);
        yield* harness.engine
          .dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("cmd-gemini-fast-completed"),
            threadId: input.threadId,
            session: {
              threadId: input.threadId,
              status: "ready",
              providerName: "gemini",
              providerInstanceId: geminiInstanceId,
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: completedAt,
            },
            createdAt: completedAt,
          })
          .pipe(Effect.orDie);
        yield* Deferred.succeed(settledInSendTurn, undefined);
        return { threadId: input.threadId, turnId };
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-gemini-fast-turn-start"),
        threadId,
        message: {
          messageId: MessageId.make("msg-gemini-fast"),
          role: "user",
          text: "quick answer",
          attachments: [],
        },
        modelSelection: {
          instanceId: geminiInstanceId,
          model: "gemini-4-neon",
          options: [{ id: "reasoningEffort", value: "high" }],
        },
        runtimeMode: "full-access",
        interactionMode: "default",
        createdAt: now,
      }),
    );

    await Effect.runPromise(Deferred.await(settledInSendTurn));
    await waitFor(async () => {
      const detail = await harness.readThreadDetail(threadId);
      return detail?.latestTurn?.turnId === turnId && detail.latestTurn.state === "completed";
    });
    await harness.drain();
    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    expect(thread?.session?.status).toBe("ready");
    expect(thread?.session?.activeTurnId).toBeNull();
    expect(thread?.latestTurn).toMatchObject({
      turnId,
      state: "completed",
    });
  });

  it("binds request epoch and pending_message_id when promoting a post-move steer to next turn", async () => {
    const harness = await createHarness({ liveSteer: "supported" });
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = ThreadId.make("thread-1");
    const oldTurnId = TurnId.make("turn-pre-move");
    const nextTurnId = TurnId.make("turn-steer-next");
    const steerMessageId = asMessageId("msg-post-move-steer");

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-steer-promote-project-2"),
        projectId: asProjectId("project-2"),
        title: "Destination Project",
        workspaceRoot: "/tmp/provider-project-2",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt: now,
      }),
    );

    // Stale running projection while the native runtime has already finished oldTurnId.
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-steer-promote-stale-session"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "full-access",
          activeTurnId: oldTurnId,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    // Move thread to project-2, establishing a workspace fence.
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-steer-promote-move"),
        threadId,
        projectId: asProjectId("project-2"),
      }),
    );

    // Native steerTurn finds no active turn (stale projection), triggering deliverPersistedSteerAsNextTurn.
    harness.steerTurn.mockReturnValue(
      Effect.fail(
        new ProviderAdapterRequestError({
          provider: "codex",
          method: "turn/steer",
          detail: "no active turn to steer",
        }),
      ),
    );
    harness.sendTurn.mockImplementation(() => Effect.succeed({ threadId, turnId: nextTurnId }));

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.steer",
        commandId: CommandId.make("cmd-steer-promote-request"),
        threadId,
        message: {
          messageId: steerMessageId,
          role: "user",
          text: "Continue in destination project",
          attachments: [],
        },
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );

    await waitFor(async () => {
      const detail = await harness.readThreadDetail(threadId);
      return detail?.session?.activeTurnId === nextTurnId;
    });
    await harness.drain();

    const context = await harness.getThreadCheckpointContext(threadId, nextTurnId);
    expect(Option.isSome(context)).toBe(true);
    if (Option.isSome(context)) {
      expect(context.value.projectId).toBe("project-2");
      expect(context.value.workspaceFence?.eligibleTurn).toBe(true);
    }

    const rows = await Effect.runPromise(
      harness.sql<{ readonly pendingMessageId: string | null }>`
        SELECT pending_message_id AS "pendingMessageId"
        FROM projection_turns
        WHERE thread_id = ${threadId} AND turn_id = ${nextTurnId}
      `,
    );
    expect(rows).toEqual([{ pendingMessageId: steerMessageId }]);
  });

  it("restarts a moved Gemini thread with a fresh session and visible context after an in-flight self-move", async () => {
    const geminiSelection: ModelSelection = {
      instanceId: ProviderInstanceId.make("gemini"),
      model: "gemini-pro-orchestrator-neon",
    };
    const harness = await createHarness({
      distinctNativeTurns: true,
      threadModelSelection: geminiSelection,
    });
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = ThreadId.make("thread-1");
    fs.mkdirSync(path.dirname(harness.systemPromptPath), { recursive: true });
    fs.writeFileSync(harness.systemPromptPath, "Keep persona across workspace moves.", "utf8");

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-gemini-move-project-2"),
        projectId: asProjectId("project-2"),
        title: "torch-vtuber",
        workspaceRoot: "/tmp/provider-project-2",
        defaultModelSelection: geminiSelection,
        createdAt: now,
      }),
    );

    const firstTurn = harness.observeNextProviderTurn(asMessageId("msg-gemini-move-1"), {
      opening: true,
    });
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-gemini-move-turn-1"),
        threadId,
        message: {
          messageId: asMessageId("msg-gemini-move-1"),
          role: "user",
          text: "Create torch-vtuber and move this thread into it",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await firstTurn.waitForRunning();
    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      cwd: "/tmp/provider-project",
    });

    // Thread moves itself while turn 1 is still running; turn 1 finishes in old workspace.
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-gemini-self-move"),
        threadId,
        projectId: asProjectId("project-2"),
      }),
    );
    await harness.markThreadReady(threadId, "2026-01-01T00:01:00.000Z", firstTurn);

    // Next user turn must open a fresh Gemini session in project-2 (resumeCursor: null)
    // and transfer the visible conversation context + custom system prompt.
    const secondTurn = harness.observeNextProviderTurn(asMessageId("msg-gemini-move-2"), {
      opening: true,
    });
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-gemini-move-turn-2"),
        threadId,
        message: {
          messageId: asMessageId("msg-gemini-move-2"),
          role: "user",
          text: "Now remove her halo in the new project",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: "2026-01-01T00:02:00.000Z",
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 2);
    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    await secondTurn.waitForRunning();
    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
      threadId,
      cwd: "/tmp/provider-project-2",
      resumeCursor: null,
      runtimeMode: "full-access",
      interactionMode: "gemini-bypass",
    });
    const secondInput = harness.sendTurn.mock.calls[1]?.[0]?.input ?? "";
    expect(secondInput).toContain("System prompt:\nKeep persona across workspace moves.");
    expect(secondInput).toContain("You are taking over an existing Cafe Code chat");
    expect(secondInput).toContain("User:\nCreate torch-vtuber and move this thread into it");
    expect(secondInput).toContain("Current user request:\nNow remove her halo in the new project");

    // Subsequent turns in project-2 reuse the new session natively without re-bootstrapping.
    await harness.markThreadReady(threadId, "2026-01-01T00:03:00.000Z", secondTurn);
    const thirdTurn = harness.observeNextProviderTurn(asMessageId("msg-gemini-move-3"));
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-gemini-move-turn-3"),
        threadId,
        message: {
          messageId: asMessageId("msg-gemini-move-3"),
          role: "user",
          text: "Looks good, export PNG",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: "2026-01-01T00:04:00.000Z",
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 3);
    await thirdTurn.waitForRunning();
    expect(harness.startSession).toHaveBeenCalledTimes(2);
    expect(harness.sendTurn.mock.calls[2]?.[0]?.input).toBe("Looks good, export PNG");
  });

  it("clears stale persisted cursor and bootstraps context for a moved Gemini thread with no live session", async () => {
    const geminiSelection: ModelSelection = {
      instanceId: ProviderInstanceId.make("gemini"),
      model: "gemini-pro-orchestrator-neon",
    };
    const harness = await createHarness({
      distinctNativeTurns: true,
      threadModelSelection: geminiSelection,
    });
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = ThreadId.make("thread-1");

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-gemini-stopped-move-project-2"),
        projectId: asProjectId("project-2"),
        title: "Destination",
        workspaceRoot: "/tmp/provider-project-2",
        defaultModelSelection: geminiSelection,
        createdAt: now,
      }),
    );

    const firstTurn = harness.observeNextProviderTurn(asMessageId("msg-gemini-stopped-1"), {
      opening: true,
    });
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-gemini-stopped-turn-1"),
        threadId,
        message: {
          messageId: asMessageId("msg-gemini-stopped-1"),
          role: "user",
          text: "Remember this before stopping",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await firstTurn.waitForRunning();
    await harness.markThreadReady(threadId, "2026-01-01T00:01:00.000Z", firstTurn);

    // Simulate a stopped/reaped/restarted runtime where only the persisted binding remains.
    harness.runtimeSessions.splice(0, harness.runtimeSessions.length);
    harness.durableProviderBindings.push({
      threadId,
      provider: ProviderDriverKind.make("gemini"),
      providerInstanceId: ProviderInstanceId.make("gemini"),
      adapterKey: "gemini",
      runtimeMode: "full-access",
      status: "stopped",
      lastSeenAt: "2026-01-01T00:01:00.000Z",
      resumeCursor: {
        version: 1,
        instanceId: ProviderInstanceId.make("gemini"),
        threadId,
        cwd: "/tmp/provider-project",
        sessionId: "stale-old-cwd-session",
      },
      runtimePayload: { cwd: "/tmp/provider-project" },
    });

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-gemini-stopped-move"),
        threadId,
        projectId: asProjectId("project-2"),
      }),
    );

    const secondTurn = harness.observeNextProviderTurn(asMessageId("msg-gemini-stopped-2"), {
      opening: true,
    });
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-gemini-stopped-turn-2"),
        threadId,
        message: {
          messageId: asMessageId("msg-gemini-stopped-2"),
          role: "user",
          text: "Continue after restart in new project",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: "2026-01-01T00:02:00.000Z",
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 2);
    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    await secondTurn.waitForRunning();
    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
      threadId,
      cwd: "/tmp/provider-project-2",
      resumeCursor: null,
    });
    const secondInput = harness.sendTurn.mock.calls[1]?.[0]?.input ?? "";
    expect(secondInput).toContain("You are taking over an existing Cafe Code chat");
    expect(secondInput).toContain("User:\nRemember this before stopping");
    expect(secondInput).toContain("Current user request:\nContinue after restart in new project");
  });

  it("retains pending workspace context bootstrap across a failed sendTurn retry", async () => {
    const geminiSelection: ModelSelection = {
      instanceId: ProviderInstanceId.make("gemini"),
      model: "gemini-pro-orchestrator-neon",
    };
    const harness = await createHarness({
      distinctNativeTurns: true,
      threadModelSelection: geminiSelection,
    });
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = ThreadId.make("thread-1");

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-gemini-retry-project-2"),
        projectId: asProjectId("project-2"),
        title: "Destination",
        workspaceRoot: "/tmp/provider-project-2",
        defaultModelSelection: geminiSelection,
        createdAt: now,
      }),
    );

    const firstTurn = harness.observeNextProviderTurn(asMessageId("msg-gemini-retry-1"), {
      opening: true,
    });
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-gemini-retry-turn-1"),
        threadId,
        message: {
          messageId: asMessageId("msg-gemini-retry-1"),
          role: "user",
          text: "Prior context that must survive a send retry",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await firstTurn.waitForRunning();
    await harness.markThreadReady(threadId, "2026-01-01T00:01:00.000Z", firstTurn);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-gemini-retry-move"),
        threadId,
        projectId: asProjectId("project-2"),
      }),
    );

    // Fresh session opens in project-2, then sendTurn transiently fails.
    harness.sendTurn.mockImplementationOnce(() =>
      Effect.fail(
        new ProviderAdapterRequestError({
          provider: "gemini",
          method: "session/prompt",
          detail: "transient failure",
        }),
      ),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-gemini-retry-turn-2a"),
        threadId,
        message: {
          messageId: asMessageId("msg-gemini-retry-2a"),
          role: "user",
          text: "First attempt in project 2",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: "2026-01-01T00:02:00.000Z",
      }),
    );
    await waitFor(
      async () =>
        (await harness.readThreadDetail(threadId))?.activities.some(
          (activity) => activity.kind === "provider.turn.start.failed",
        ) === true,
    );
    await harness.drain();
    expect(harness.startSession).toHaveBeenCalledTimes(2);
    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
      cwd: "/tmp/provider-project-2",
      resumeCursor: null,
    });

    // Retry reuses the already-opened fresh session in project-2 AND still delivers prior context.
    const retryTurn = harness.observeNextProviderTurn(asMessageId("msg-gemini-retry-2b"));
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-gemini-retry-turn-2b"),
        threadId,
        message: {
          messageId: asMessageId("msg-gemini-retry-2b"),
          role: "user",
          text: "Retry attempt in project 2",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: "2026-01-01T00:03:00.000Z",
      }),
    );
    await waitFor(() => harness.sendTurn.mock.calls.length === 3);
    await retryTurn.waitForRunning();
    expect(harness.startSession).toHaveBeenCalledTimes(2);
    const retryInput = harness.sendTurn.mock.calls[2]?.[0]?.input ?? "";
    expect(retryInput).toContain("You are taking over an existing Cafe Code chat");
    expect(retryInput).toContain("User:\nPrior context that must survive a send retry");
    expect(retryInput).toContain("Current user request:\nRetry attempt in project 2");
  });

  it("handles OpenCode and Axiom workspace moves with fresh sessions and gates Axiom slash commands until context delivers", async () => {
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = ThreadId.make("thread-1");

    for (const driver of ["opencode", "axiom"] as const) {
      const selection: ModelSelection = {
        instanceId: ProviderInstanceId.make(driver),
        model: driver === "opencode" ? "openai/gpt-5" : "native-model",
      };
      const harness = await createHarness({
        distinctNativeTurns: true,
        threadModelSelection: selection,
      });
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "project.create",
          commandId: CommandId.make(`cmd-${driver}-move-project-2`),
          projectId: asProjectId("project-2"),
          title: "Destination",
          workspaceRoot: "/tmp/provider-project-2",
          defaultModelSelection: selection,
          createdAt: now,
        }),
      );

      const firstTurn = harness.observeNextProviderTurn(asMessageId(`msg-${driver}-move-1`), {
        opening: true,
      });
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(`cmd-${driver}-move-turn-1`),
          threadId,
          message: {
            messageId: asMessageId(`msg-${driver}-move-1`),
            role: "user",
            text: `Initial ${driver} message`,
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "full-access",
          createdAt: now,
        }),
      );
      await waitFor(() => harness.sendTurn.mock.calls.length === 1);
      await firstTurn.waitForRunning();
      await harness.markThreadReady(threadId, "2026-01-01T00:01:00.000Z", firstTurn);

      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.meta.update",
          commandId: CommandId.make(`cmd-${driver}-move`),
          threadId,
          projectId: asProjectId("project-2"),
        }),
      );

      if (driver === "axiom") {
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.turn.start",
            commandId: CommandId.make("cmd-axiom-move-command-blocked"),
            threadId,
            message: {
              messageId: asMessageId("msg-axiom-move-help"),
              role: "user",
              text: "/help",
              attachments: [],
            },
            axiomCommand: { name: "help" },
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            runtimeMode: "full-access",
            createdAt: "2026-01-01T00:01:30.000Z",
          }),
        );
        await waitFor(
          async () =>
            (await harness.readThreadDetail(threadId))?.activities.some(
              (activity) => activity.kind === "provider.turn.start.failed",
            ) === true,
        );
        await harness.drain();
        // Blocking the command must not destroy the old session or start a blank replacement.
        expect(harness.startSession).toHaveBeenCalledTimes(1);
        expect(harness.sendTurn).toHaveBeenCalledTimes(1);
      }

      const secondTurn = harness.observeNextProviderTurn(asMessageId(`msg-${driver}-move-2`), {
        opening: true,
      });
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(`cmd-${driver}-move-turn-2`),
          threadId,
          message: {
            messageId: asMessageId(`msg-${driver}-move-2`),
            role: "user",
            text: `Continue ${driver} in project 2`,
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "full-access",
          createdAt: "2026-01-01T00:02:00.000Z",
        }),
      );
      await waitFor(() => harness.startSession.mock.calls.length === 2);
      await waitFor(() => harness.sendTurn.mock.calls.length === 2);
      await secondTurn.waitForRunning();
      expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
        cwd: "/tmp/provider-project-2",
        resumeCursor: null,
      });
      const secondInput = harness.sendTurn.mock.calls[1]?.[0]?.input ?? "";
      expect(secondInput).toContain("You are taking over an existing Cafe Code chat");
      expect(secondInput).toContain(`User:\nInitial ${driver} message`);
      expect(secondInput).toContain(`Current user request:\nContinue ${driver} in project 2`);
    }
  });

  it("keeps the original Gemini session intact when moved away and back before the next turn", async () => {
    const geminiSelection: ModelSelection = {
      instanceId: ProviderInstanceId.make("gemini"),
      model: "gemini-pro-orchestrator-neon",
    };
    const harness = await createHarness({
      distinctNativeTurns: true,
      threadModelSelection: geminiSelection,
    });
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = ThreadId.make("thread-1");

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-gemini-roundtrip-project-2"),
        projectId: asProjectId("project-2"),
        title: "Temporary Project",
        workspaceRoot: "/tmp/provider-project-2",
        defaultModelSelection: geminiSelection,
        createdAt: now,
      }),
    );

    const firstTurn = harness.observeNextProviderTurn(asMessageId("msg-gemini-roundtrip-1"), {
      opening: true,
    });
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-gemini-roundtrip-turn-1"),
        threadId,
        message: {
          messageId: asMessageId("msg-gemini-roundtrip-1"),
          role: "user",
          text: "First message in original project",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await firstTurn.waitForRunning();
    await harness.markThreadReady(threadId, "2026-01-01T00:01:00.000Z", firstTurn);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-gemini-roundtrip-away"),
        threadId,
        projectId: asProjectId("project-2"),
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-gemini-roundtrip-back"),
        threadId,
        projectId: asProjectId("project-1"),
      }),
    );

    const secondTurn = harness.observeNextProviderTurn(asMessageId("msg-gemini-roundtrip-2"));
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-gemini-roundtrip-turn-2"),
        threadId,
        message: {
          messageId: asMessageId("msg-gemini-roundtrip-2"),
          role: "user",
          text: "Back in original project",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: "2026-01-01T00:02:00.000Z",
      }),
    );
    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    await secondTurn.waitForRunning();
    expect(harness.startSession).toHaveBeenCalledTimes(1);
    expect(harness.sendTurn.mock.calls[1]?.[0]?.input).toBe("Back in original project");
  });

  it("retains native resumeCursor without visible-context bootstrap when moving Codex or Grok threads", async () => {
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = ThreadId.make("thread-1");

    for (const driver of ["codex", "grok"] as const) {
      const selection: ModelSelection = {
        instanceId: ProviderInstanceId.make(driver),
        model: driver === "codex" ? "gpt-5-codex" : "grok-4.6",
      };
      const harness = await createHarness({
        distinctNativeTurns: true,
        threadModelSelection: selection,
      });
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "project.create",
          commandId: CommandId.make(`cmd-${driver}-native-move-project-2`),
          projectId: asProjectId("project-2"),
          title: "Destination",
          workspaceRoot: "/tmp/provider-project-2",
          defaultModelSelection: selection,
          createdAt: now,
        }),
      );

      const firstTurn = harness.observeNextProviderTurn(asMessageId(`msg-${driver}-native-1`), {
        opening: true,
      });
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(`cmd-${driver}-native-turn-1`),
          threadId,
          message: {
            messageId: asMessageId(`msg-${driver}-native-1`),
            role: "user",
            text: `Initial ${driver} message`,
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "full-access",
          createdAt: now,
        }),
      );
      await waitFor(() => harness.sendTurn.mock.calls.length === 1);
      await firstTurn.waitForRunning();
      await harness.markThreadReady(threadId, "2026-01-01T00:01:00.000Z", firstTurn);

      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.meta.update",
          commandId: CommandId.make(`cmd-${driver}-native-move`),
          threadId,
          projectId: asProjectId("project-2"),
        }),
      );

      const secondTurn = harness.observeNextProviderTurn(asMessageId(`msg-${driver}-native-2`), {
        opening: true,
      });
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(`cmd-${driver}-native-turn-2`),
          threadId,
          message: {
            messageId: asMessageId(`msg-${driver}-native-2`),
            role: "user",
            text: `Continue ${driver} natively`,
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "full-access",
          createdAt: "2026-01-01T00:02:00.000Z",
        }),
      );
      await waitFor(() => harness.startSession.mock.calls.length === 2);
      await waitFor(() => harness.sendTurn.mock.calls.length === 2);
      await secondTurn.waitForRunning();
      expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
        cwd: "/tmp/provider-project-2",
        resumeCursor: { opaque: "resume-1" },
      });
      expect(harness.sendTurn.mock.calls[1]?.[0]?.input).toBe(`Continue ${driver} natively`);
    }
  });

  it("opens a fresh Gemini session with visible context for a legacy stopped binding when native home toggles", async () => {
    const geminiSelection: ModelSelection = {
      instanceId: ProviderInstanceId.make("gemini"),
      model: "gemini-pro-orchestrator-neon",
    };
    const continuationKeys = new Map<string, string>([
      [
        "gemini",
        "gemini:instance:gemini:home:f6f318134c88f28b952348aa82bb2f67c88444382071c0027c7df5fc6f111111",
      ],
    ]);
    const harness = await createHarness({
      distinctNativeTurns: true,
      threadModelSelection: geminiSelection,
      providerContinuationKeys: continuationKeys,
    });
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = ThreadId.make("thread-1");

    const firstTurn = harness.observeNextProviderTurn(asMessageId("msg-legacy-home-1"), {
      opening: true,
    });
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-legacy-home-turn-1"),
        threadId,
        message: {
          messageId: asMessageId("msg-legacy-home-1"),
          role: "user",
          text: "Remember this before toggling to shared home",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await firstTurn.waitForRunning();
    await harness.markThreadReady(threadId, "2026-01-01T00:01:00.000Z", firstTurn);

    // Pre-fix stopped Gemini binding with legacy nativeHomeScope and no continuationKey in runtimePayload.
    harness.runtimeSessions.splice(0, harness.runtimeSessions.length);
    harness.durableProviderBindings.push({
      threadId,
      provider: ProviderDriverKind.make("gemini"),
      providerInstanceId: ProviderInstanceId.make("gemini"),
      adapterKey: "gemini",
      runtimeMode: "full-access",
      status: "stopped",
      lastSeenAt: "2026-01-01T00:01:00.000Z",
      resumeCursor: {
        version: 1,
        instanceId: ProviderInstanceId.make("gemini"),
        threadId,
        cwd: "/tmp/provider-project",
        sessionId: "legacy-private-gemini-session",
        nativeHomeScope: "f6f318134c88f28b952348aa82bb2f67c88444382071c0027c7df5fc6f111111",
      },
      runtimePayload: { cwd: "/tmp/provider-project" },
    });

    // Flip same instance to shared home.
    continuationKeys.set("gemini", "gemini:instance:gemini");

    const secondTurn = harness.observeNextProviderTurn(asMessageId("msg-legacy-home-2"), {
      opening: true,
    });
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-legacy-home-turn-2"),
        threadId,
        message: {
          messageId: asMessageId("msg-legacy-home-2"),
          role: "user",
          text: "Continue after toggling home",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: "2026-01-01T00:02:00.000Z",
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 2);
    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    await secondTurn.waitForRunning();
    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
      threadId,
      providerInstanceId: ProviderInstanceId.make("gemini"),
      resumeCursor: null,
    });
    const secondInput = harness.sendTurn.mock.calls[1]?.[0]?.input ?? "";
    expect(secondInput).toContain("You are taking over an existing Cafe Code chat");
    expect(secondInput).toContain("User:\nRemember this before toggling to shared home");
    expect(secondInput).toContain("Current user request:\nContinue after toggling home");
  });

  it("opens a fresh session with visible context when same-instance continuationKey changes for Gemini or Codex", async () => {
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = ThreadId.make("thread-1");

    for (const driver of ["gemini", "codex"] as const) {
      const selection: ModelSelection = {
        instanceId: ProviderInstanceId.make(driver),
        model: driver === "gemini" ? "gemini-pro-orchestrator-neon" : "gpt-5-codex",
      };
      const privateKey = `${driver}:home:/private`;
      const sharedKey = `${driver}:home:/shared`;
      const continuationKeys = new Map<string, string>([[driver, privateKey]]);
      const harness = await createHarness({
        distinctNativeTurns: true,
        threadModelSelection: selection,
        providerContinuationKeys: continuationKeys,
      });

      const firstTurn = harness.observeNextProviderTurn(asMessageId(`msg-${driver}-key-1`), {
        opening: true,
      });
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(`cmd-${driver}-key-turn-1`),
          threadId,
          message: {
            messageId: asMessageId(`msg-${driver}-key-1`),
            role: "user",
            text: `Initial ${driver} message in private home`,
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "full-access",
          createdAt: now,
        }),
      );
      await waitFor(() => harness.sendTurn.mock.calls.length === 1);
      await firstTurn.waitForRunning();
      await harness.markThreadReady(threadId, "2026-01-01T00:01:00.000Z", firstTurn);

      harness.runtimeSessions.splice(0, harness.runtimeSessions.length);
      harness.durableProviderBindings.push({
        threadId,
        provider: ProviderDriverKind.make(driver),
        providerInstanceId: ProviderInstanceId.make(driver),
        adapterKey: driver,
        runtimeMode: "full-access",
        status: "stopped",
        lastSeenAt: "2026-01-01T00:01:00.000Z",
        resumeCursor: { opaque: `${driver}-private-cursor` },
        runtimePayload: { cwd: "/tmp/provider-project", continuationKey: privateKey },
      });

      continuationKeys.set(driver, sharedKey);

      const secondTurn = harness.observeNextProviderTurn(asMessageId(`msg-${driver}-key-2`), {
        opening: true,
      });
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(`cmd-${driver}-key-turn-2`),
          threadId,
          message: {
            messageId: asMessageId(`msg-${driver}-key-2`),
            role: "user",
            text: `Continue ${driver} in shared home`,
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "full-access",
          createdAt: "2026-01-01T00:02:00.000Z",
        }),
      );
      await waitFor(() => harness.startSession.mock.calls.length === 2);
      await waitFor(() => harness.sendTurn.mock.calls.length === 2);
      await secondTurn.waitForRunning();
      expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
        threadId,
        providerInstanceId: ProviderInstanceId.make(driver),
        resumeCursor: null,
      });
      const secondInput = harness.sendTurn.mock.calls[1]?.[0]?.input ?? "";
      expect(secondInput).toContain("You are taking over an existing Cafe Code chat");
      expect(secondInput).toContain(`User:\nInitial ${driver} message in private home`);
      expect(secondInput).toContain(`Current user request:\nContinue ${driver} in shared home`);
    }
  });

  it("retains same-instance continuation context bootstrap across a failed sendTurn retry and consumes it on success", async () => {
    const geminiSelection: ModelSelection = {
      instanceId: ProviderInstanceId.make("gemini"),
      model: "gemini-pro-orchestrator-neon",
    };
    const continuationKeys = new Map<string, string>([
      ["gemini", "gemini:instance:gemini:home:private"],
    ]);
    const harness = await createHarness({
      distinctNativeTurns: true,
      threadModelSelection: geminiSelection,
      providerContinuationKeys: continuationKeys,
    });
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = ThreadId.make("thread-1");

    const firstTurn = harness.observeNextProviderTurn(asMessageId("msg-home-retry-1"), {
      opening: true,
    });
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-home-retry-turn-1"),
        threadId,
        message: {
          messageId: asMessageId("msg-home-retry-1"),
          role: "user",
          text: "Context before home change",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await firstTurn.waitForRunning();
    await harness.markThreadReady(threadId, "2026-01-01T00:01:00.000Z", firstTurn);

    harness.runtimeSessions.splice(0, harness.runtimeSessions.length);
    harness.durableProviderBindings.push({
      threadId,
      provider: ProviderDriverKind.make("gemini"),
      providerInstanceId: ProviderInstanceId.make("gemini"),
      adapterKey: "gemini",
      runtimeMode: "full-access",
      status: "stopped",
      lastSeenAt: "2026-01-01T00:01:00.000Z",
      resumeCursor: { opaque: "private-cursor" },
      runtimePayload: {
        cwd: "/tmp/provider-project",
        continuationKey: "gemini:instance:gemini:home:private",
      },
    });
    continuationKeys.set("gemini", "gemini:instance:gemini");

    harness.sendTurn.mockImplementationOnce(() =>
      Effect.fail(
        new ProviderAdapterRequestError({
          provider: "gemini",
          method: "session/prompt",
          detail: "transient failure",
        }),
      ),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-home-retry-turn-2a"),
        threadId,
        message: {
          messageId: asMessageId("msg-home-retry-2a"),
          role: "user",
          text: "Failed send in shared home",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: "2026-01-01T00:02:00.000Z",
      }),
    );
    await waitFor(
      async () =>
        (await harness.readThreadDetail(threadId))?.activities.some(
          (activity) => activity.kind === "provider.turn.start.failed",
        ) === true,
    );
    await harness.drain();
    expect(harness.startSession).toHaveBeenCalledTimes(2);
    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({ resumeCursor: null });

    const retryTurn = harness.observeNextProviderTurn(asMessageId("msg-home-retry-2b"));
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-home-retry-turn-2b"),
        threadId,
        message: {
          messageId: asMessageId("msg-home-retry-2b"),
          role: "user",
          text: "Retry send in shared home",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: "2026-01-01T00:03:00.000Z",
      }),
    );
    await waitFor(() => harness.sendTurn.mock.calls.length === 3);
    await retryTurn.waitForRunning();
    expect(harness.startSession).toHaveBeenCalledTimes(2);
    const retryInput = harness.sendTurn.mock.calls[2]?.[0]?.input ?? "";
    expect(retryInput).toContain("You are taking over an existing Cafe Code chat");
    expect(retryInput).toContain("User:\nContext before home change");
    expect(retryInput).toContain("Current user request:\nRetry send in shared home");
    await harness.markThreadReady(threadId, "2026-01-01T00:04:00.000Z", retryTurn);

    const thirdTurn = harness.observeNextProviderTurn(asMessageId("msg-home-retry-3"));
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-home-retry-turn-3"),
        threadId,
        message: {
          messageId: asMessageId("msg-home-retry-3"),
          role: "user",
          text: "Follow up after bootstrap consumed",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: "2026-01-01T00:05:00.000Z",
      }),
    );
    await waitFor(() => harness.sendTurn.mock.calls.length === 4);
    await thirdTurn.waitForRunning();
    expect(harness.sendTurn.mock.calls[3]?.[0]?.input).toBe("Follow up after bootstrap consumed");
  });

  it("resumes the original session without bootstrap when a home toggle round-trips before sending", async () => {
    const geminiSelection: ModelSelection = {
      instanceId: ProviderInstanceId.make("gemini"),
      model: "gemini-pro-orchestrator-neon",
    };
    const privateKey = "gemini:instance:gemini:home:private";
    const continuationKeys = new Map<string, string>([["gemini", privateKey]]);
    const harness = await createHarness({
      distinctNativeTurns: true,
      threadModelSelection: geminiSelection,
      providerContinuationKeys: continuationKeys,
    });
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = ThreadId.make("thread-1");

    const firstTurn = harness.observeNextProviderTurn(asMessageId("msg-roundtrip-home-1"), {
      opening: true,
    });
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-roundtrip-home-turn-1"),
        threadId,
        message: {
          messageId: asMessageId("msg-roundtrip-home-1"),
          role: "user",
          text: "First message in private home",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await firstTurn.waitForRunning();
    await harness.markThreadReady(threadId, "2026-01-01T00:01:00.000Z", firstTurn);

    harness.runtimeSessions.splice(0, harness.runtimeSessions.length);
    harness.durableProviderBindings.push({
      threadId,
      provider: ProviderDriverKind.make("gemini"),
      providerInstanceId: ProviderInstanceId.make("gemini"),
      adapterKey: "gemini",
      runtimeMode: "full-access",
      status: "stopped",
      lastSeenAt: "2026-01-01T00:01:00.000Z",
      resumeCursor: { opaque: "private-cursor" },
      runtimePayload: { cwd: "/tmp/provider-project", continuationKey: privateKey },
    });

    // Flip private -> shared, then back to private without sending in between.
    continuationKeys.set("gemini", "gemini:instance:gemini");
    continuationKeys.set("gemini", privateKey);

    const secondTurn = harness.observeNextProviderTurn(asMessageId("msg-roundtrip-home-2"), {
      opening: true,
    });
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-roundtrip-home-turn-2"),
        threadId,
        message: {
          messageId: asMessageId("msg-roundtrip-home-2"),
          role: "user",
          text: "Back in original home",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: "2026-01-01T00:02:00.000Z",
      }),
    );
    await waitFor(() => harness.startSession.mock.calls.length === 2);
    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    await secondTurn.waitForRunning();
    expect(harness.startSession.mock.calls[1]?.[1]).not.toHaveProperty("resumeCursor", null);
    expect(harness.sendTurn.mock.calls[1]?.[0]?.input).toBe("Back in original home");
  });
});
