import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@cafecode/contracts";
import { assert, it } from "@effect/vitest";
import { assertTrue } from "@effect/vitest/utils";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import { ServerConfig } from "./config.ts";
import {
  OrchestrationEngineService,
  type OrchestrationEngineShape,
} from "./orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "./orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProviderRegistry } from "./provider/Services/ProviderRegistry.ts";
import { ServerLifecycleEvents, ServerLifecycleEventsLive } from "./serverLifecycleEvents.ts";
import { ServerSettingsService } from "./serverSettings.ts";
import {
  getAutoBootstrapDefaultModelSelection,
  makeCommandGate,
  resolveAutoBootstrapWelcomeTargets,
  ServerRuntimeStartupError,
} from "./serverRuntimeStartup.ts";

it.effect("enqueueCommand waits for readiness and then drains queued work", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const executionCount = yield* Ref.make(0);
      const commandGate = yield* makeCommandGate;

      const queuedCommandFiber = yield* commandGate
        .enqueueCommand(Ref.updateAndGet(executionCount, (count) => count + 1))
        .pipe(Effect.forkScoped);

      yield* Effect.yieldNow;
      assert.equal(yield* Ref.get(executionCount), 0);

      yield* commandGate.signalCommandReady;

      const result = yield* Fiber.join(queuedCommandFiber);
      assert.equal(result, 1);
      assert.equal(yield* Ref.get(executionCount), 1);
    }),
  ),
);

it.effect("enqueueCommand fails queued work when readiness fails", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const commandGate = yield* makeCommandGate;
      const failure = yield* Deferred.make<void, never>();

      const queuedCommandFiber = yield* commandGate
        .enqueueCommand(Deferred.await(failure).pipe(Effect.as("should-not-run")))
        .pipe(Effect.forkScoped);

      yield* commandGate.failCommandReady(
        new ServerRuntimeStartupError({
          message: "startup failed",
        }),
      );

      const error = yield* Effect.flip(Fiber.join(queuedCommandFiber));
      assert.equal(error.message, "startup failed");
    }),
  ),
);

it.effect("resolveAutoBootstrapWelcomeTargets returns existing project and thread ids", () => {
  const bootstrapProjectId = ProjectId.make("project-startup-bootstrap");
  const bootstrapThreadId = ThreadId.make("thread-startup-bootstrap");

  return Effect.gen(function* () {
    const dispatchCalls = yield* Ref.make<ReadonlyArray<string>>([]);
    const targets = yield* resolveAutoBootstrapWelcomeTargets.pipe(
      Effect.provideService(ServerConfig, {
        cwd: "/tmp/startup-project",
        autoBootstrapProjectFromCwd: true,
      } as never),
      Effect.provideService(ProjectionSnapshotQuery, {
        hasActiveDesktopWork: () => Effect.succeed(false),
        getCommandReadModel: () => Effect.die("unused"),
        getSnapshot: () => Effect.die("unused"),
        getShellSnapshot: () => Effect.die("unused"),
        getArchivedShellSnapshot: () => Effect.die("unused"),
        getDeletedShellSnapshot: () => Effect.die("unused"),
        getSnapshotSequence: () => Effect.die("unused"),
        getThreadForkSourceVersion: () => Effect.die("unused"),
        hasPendingContextBootstrap: () => Effect.succeed(false),
        getThreadForkMessageCount: () => Effect.die("unused"),
        getCounts: () => Effect.die("unused"),
        getActiveProjectByWorkspaceRoot: () =>
          Effect.succeed(
            Option.some({
              id: bootstrapProjectId,
              title: "Startup Project",
              workspaceRoot: "/tmp/startup-project",
              defaultModelSelection: getAutoBootstrapDefaultModelSelection(),
              scripts: [],
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
              deletedAt: null,
            }),
          ),
        getProjectShellById: () => Effect.die("unused"),
        getFirstActiveThreadIdByProjectId: () => Effect.succeed(Option.some(bootstrapThreadId)),
        getThreadCheckpointContext: () => Effect.succeed(Option.none()),
        getThreadShellById: () => Effect.die("unused"),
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
      Effect.provideService(OrchestrationEngineService, {
        readEvents: () => Stream.empty,
        dispatch: (command) =>
          Ref.update(dispatchCalls, (calls) => [...calls, command.type]).pipe(
            Effect.as({ sequence: 1 }),
          ),
        retireThreadForHardDelete: () => Effect.die("unused"),
        purgeHardDeletedThread: () => Effect.die("unused"),
        diagnosticsSnapshot: Effect.succeed({
          commandQueueDepth: 0,
          acceptedCommandCount: 0,
          rejectedCommandCount: 0,
          failedCommandCount: 0,
          commandReadModelSequence: 0,
        }),
        streamDomainEvents: Stream.empty,
      } satisfies OrchestrationEngineShape),
      Effect.provide(NodeServices.layer),
    );

    assert.deepStrictEqual(targets, {
      bootstrapProjectId,
      bootstrapThreadId,
    });
    assert.deepStrictEqual(yield* Ref.get(dispatchCalls), []);
  });
});

it.effect.each([false, true])(
  "bootstraps the initial thread from settings, deferring an unavailable assigned plugin (%s)",
  (pluginUnavailable) =>
    Effect.gen(function* () {
      const dispatchedCommands = yield* Ref.make<
        ReadonlyArray<Parameters<OrchestrationEngineShape["dispatch"]>[0]>
      >([]);
      const codexId = ProviderInstanceId.make("codex");
      const pluginId = ProviderInstanceId.make("lantern");
      const targets = yield* resolveAutoBootstrapWelcomeTargets.pipe(
        Effect.provideService(ServerConfig, {
          cwd: "/tmp/startup-project",
          autoBootstrapProjectFromCwd: true,
        } as never),
        Effect.provideService(ServerSettingsService, {
          getSettings: Effect.succeed({
            ...DEFAULT_SERVER_SETTINGS,
            ...(pluginUnavailable ? { defaultProviderInstanceId: pluginId } : {}),
            providerInstances: {
              [pluginId]: {
                driver: ProviderDriverKind.make(pluginId),
                enabled: true,
                config: { pluginId, protocol: "acp" },
              },
              [codexId]: {
                driver: ProviderDriverKind.make("codex"),
                enabled: true,
                defaultModel: "gpt-6.2-sol",
                defaultModelOptions: [{ id: "reasoningEffort", value: "max" }],
              },
            },
          }),
        } as never),
        Effect.provideService(ProviderRegistry, {
          getProviders: Effect.succeed([
            {
              instanceId: codexId,
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              installed: true,
              availability: "available",
              version: null,
              status: "ready",
              auth: { status: "authenticated" },
              checkedAt: "2026-12-08T00:00:00.000Z",
              models: [
                { slug: "gpt-6-astra", name: "GPT-6-Astra", isCustom: false, capabilities: null },
                {
                  slug: "gpt-6.2-sol",
                  name: "GPT-6.2-Sol",
                  isCustom: false,
                  isDefault: true,
                  capabilities: null,
                },
              ],
              slashCommands: [],
              skills: [],
            },
          ]),
        } as never),
        Effect.provideService(ProjectionSnapshotQuery, {
          hasActiveDesktopWork: () => Effect.succeed(false),
          getCommandReadModel: () => Effect.die("unused"),
          getSnapshot: () => Effect.die("unused"),
          getShellSnapshot: () => Effect.die("unused"),
          getArchivedShellSnapshot: () => Effect.die("unused"),
          getDeletedShellSnapshot: () => Effect.die("unused"),
          getSnapshotSequence: () => Effect.die("unused"),
          getThreadForkSourceVersion: () => Effect.die("unused"),
          hasPendingContextBootstrap: () => Effect.succeed(false),
          getThreadForkMessageCount: () => Effect.die("unused"),
          getCounts: () => Effect.die("unused"),
          getActiveProjectByWorkspaceRoot: () => Effect.succeed(Option.none()),
          getProjectShellById: () => Effect.die("unused"),
          getFirstActiveThreadIdByProjectId: () => Effect.succeed(Option.none()),
          getThreadCheckpointContext: () => Effect.succeed(Option.none()),
          getThreadShellById: () => Effect.die("unused"),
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
        Effect.provideService(OrchestrationEngineService, {
          readEvents: () => Stream.empty,
          dispatch: (command) =>
            Ref.update(dispatchedCommands, (calls) => [...calls, command]).pipe(
              Effect.as({ sequence: 1 }),
            ),
          retireThreadForHardDelete: () => Effect.die("unused"),
          purgeHardDeletedThread: () => Effect.die("unused"),
          diagnosticsSnapshot: Effect.succeed({
            commandQueueDepth: 0,
            acceptedCommandCount: 0,
            rejectedCommandCount: 0,
            failedCommandCount: 0,
            commandReadModelSequence: 0,
          }),
          streamDomainEvents: Stream.empty,
        } satisfies OrchestrationEngineShape),
        Effect.provide(NodeServices.layer),
      );

      assert.equal(typeof targets.bootstrapProjectId, "string");
      if (pluginUnavailable) {
        assert.equal(targets.bootstrapThreadId, undefined);
        assert.deepStrictEqual(
          (yield* Ref.get(dispatchedCommands)).map((command) => command.type),
          ["project.create"],
        );
        return;
      }
      assert.match(
        targets.bootstrapThreadId ?? "",
        /^cafe_thread_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      );
      const commands = yield* Ref.get(dispatchedCommands);
      assert.deepStrictEqual(
        commands.map((command) => command.type),
        ["project.create", "thread.create"],
      );
      assert.equal(
        commands[0]?.type === "project.create" ? commands[0].defaultModelSelection : "unexpected",
        null,
      );
      assert.deepStrictEqual(
        commands[1]?.type === "thread.create" ? commands[1].modelSelection : undefined,
        {
          instanceId: codexId,
          model: "gpt-6.2-sol",
          options: [{ id: "reasoningEffort", value: "max" }],
        },
      );
    }),
);

it.effect(
  "publishes lifecycle events without subscribers and snapshots the latest welcome/ready",
  () =>
    Effect.gen(function* () {
      const lifecycleEvents = yield* ServerLifecycleEvents;
      const environment = {
        environmentId: EnvironmentId.make("environment-test"),
        label: "Test environment",
        platform: { os: "darwin" as const, arch: "arm64" as const },
        serverVersion: "0.0.0-test",
        capabilities: { repositoryIdentity: true },
      };

      const welcome = yield* lifecycleEvents
        .publish({
          version: 1,
          type: "welcome",
          payload: {
            environment,
            cwd: "/tmp/project",
            projectName: "project",
          },
        })
        .pipe(Effect.timeoutOption("50 millis"));
      assertTrue(Option.isSome(welcome));
      assert.equal(welcome.value.sequence, 1);

      const ready = yield* lifecycleEvents
        .publish({
          version: 1,
          type: "ready",
          payload: {
            at: "2026-01-01T00:00:00.000Z",
            environment,
          },
        })
        .pipe(Effect.timeoutOption("50 millis"));
      assertTrue(Option.isSome(ready));
      assert.equal(ready.value.sequence, 2);

      const snapshot = yield* lifecycleEvents.snapshot;
      assert.equal(snapshot.sequence, 2);
      assert.deepEqual(snapshot.events.map((event) => event.type).toSorted(), ["ready", "welcome"]);
    }).pipe(Effect.provide(ServerLifecycleEventsLive)),
);
