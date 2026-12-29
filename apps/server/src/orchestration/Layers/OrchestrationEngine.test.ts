// This engine fixture qualifies real repository/SQLite paths and exact cleanup.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import fs from "node:fs";
import os from "node:os";
// Native Git/cwd ownership must use the same actual host path grammar.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import path from "node:path";

import {
  ApprovalRequestId,
  type ChatAttachment,
  CheckpointRef,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EventId,
  FollowUpQueueItemId,
  IsoDateTime,
  MessageId,
  type OrchestrationCommand,
  ProjectId,
  ThreadGroupId,
  ThreadId,
  TurnId,
  type OrchestrationEvent,
  ProviderDriverKind,
  ProviderInstanceId,
  SubagentRuntimeId,
} from "@cafecode/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { describe, expect, it } from "vitest";

import { PersistenceSqlError } from "../../persistence/Errors.ts";
import { BehaviorPlugins } from "../../behaviorPlugins/BehaviorPlugins.ts";
import { ProviderRegistry } from "../../provider/Services/ProviderRegistry.ts";
import { testPolicyCatalog } from "../promptAdmission.testSupport.ts";
import {
  computeAttachmentContentSha256,
  insertAttachmentContentCommitment,
} from "../../attachmentContentCommitment.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../../persistence/Layers/OrchestrationEventStore.ts";
import { SqlitePersistenceTest } from "../../persistence/Sqlite.test.fixture.ts";
import { makeSqlitePersistenceLive } from "../../persistence/Layers/Sqlite.ts";
import {
  OrchestrationEventStore,
  type OrchestrationEventStoreShape,
} from "../../persistence/Services/OrchestrationEventStore.ts";
import { RepositoryIdentityResolverLive } from "../../project/Layers/RepositoryIdentityResolver.ts";
import { OrchestrationEngineLive, projectCommandReadModelEvent } from "./OrchestrationEngine.ts";
import { createEmptyReadModel } from "../projector.ts";
import { OrchestrationProjectionPipelineLive } from "./ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./ProjectionSnapshotQuery.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import {
  OrchestrationProjectionPipeline,
  type OrchestrationProjectionPipelineShape,
} from "../Services/ProjectionPipeline.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import {
  readThreadForkSourceVersion,
  threadForkSourceVersionStatement,
} from "../threadForkSourceVersion.ts";
import { ServerConfig } from "../../config.ts";
import {
  buildCodexTransientFailureMarkerPayload,
  codexTransientAcceptanceCommandId,
  makeRuntimeRecoveryBarrierReader,
} from "../providerRuntimeRecovery.ts";
import { seedScheduledFollowUp } from "../scheduledFollowUp.testSupport.ts";
import {
  isSupersededSessionLifecycle,
  SESSION_LIFECYCLE_SUPERSEDED,
  sessionLifecycleSnapshot,
} from "../sessionLifecycle.ts";
import { derivePendingQuestionRequests } from "../pendingQuestions.ts";
import { registerPrivateFixture } from "../../provider/astreaPrivacy.testSupport.ts";
import { astreaDraft, ownAstreaThread } from "../../provider/astreaPrivacy.ts";
import { readAstreaAttachment, storeAstreaAttachment } from "../../provider/astreaMedia.ts";
import { makeAstreaMigration } from "../../provider/astreaMigration.ts";
import { makePersistentProviderDaemonEventJournal } from "../../providerDaemon/EventJournal.ts";
import { makeProviderDaemonCommandLedger } from "../../providerDaemon/CommandLedger.ts";
import { makeNativeHistory } from "../../provider/nativeHistory.ts";

const asProjectId = (value: string): ProjectId => ProjectId.make(value);
const asMessageId = (value: string): MessageId => MessageId.make(value);
const asTurnId = (value: string): TurnId => TurnId.make(value);
const asCheckpointRef = (value: string): CheckpointRef => CheckpointRef.make(value);

async function createOrchestrationSystem(plugins?: Layer.Layer<BehaviorPlugins>) {
  const ServerConfigLayer = ServerConfig.layerTest(process.cwd(), {
    prefix: "t3-orchestration-engine-test-",
  });
  const orchestrationLayer = Layer.mergeAll(
    OrchestrationEngineLive.pipe(
      Layer.provide(plugins ?? Layer.empty),
      Layer.provide(OrchestrationProjectionSnapshotQueryLive),
      Layer.provide(OrchestrationProjectionPipelineLive),
    ),
    OrchestrationProjectionSnapshotQueryLive,
  ).pipe(
    Layer.provide(OrchestrationEventStoreLive),
    Layer.provide(OrchestrationCommandReceiptRepositoryLive),
    Layer.provide(RepositoryIdentityResolverLive),
    Layer.provideMerge(SqlitePersistenceTest),
    Layer.provideMerge(ServerConfigLayer),
    Layer.provideMerge(NodeServices.layer),
  );
  const runtime = ManagedRuntime.make(orchestrationLayer);
  const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
  const snapshotQuery = await runtime.runPromise(Effect.service(ProjectionSnapshotQuery));
  const sql = await runtime.runPromise(Effect.service(SqlClient.SqlClient));
  const readRuntimeRecoveryBarrier = await runtime.runPromise(makeRuntimeRecoveryBarrierReader);
  return {
    engine,
    sql,
    snapshotQuery,
    readRuntimeRecoveryBarrier,
    readModel: () => runtime.runPromise(snapshotQuery.getSnapshot()),
    run: <A, E>(effect: Effect.Effect<A, E>) => runtime.runPromise(effect),
    dispose: () => runtime.dispose(),
  };
}

async function createPersistentOrchestrationSystem(dbPath: string, baseDir: string) {
  const persistenceLayer = makeSqlitePersistenceLive(dbPath);
  const serverConfigLayer = ServerConfig.layerTest(process.cwd(), baseDir);
  const orchestrationLayer = Layer.mergeAll(
    OrchestrationEngineLive.pipe(
      Layer.provide(OrchestrationProjectionSnapshotQueryLive),
      Layer.provide(OrchestrationProjectionPipelineLive),
    ),
    OrchestrationProjectionSnapshotQueryLive,
  ).pipe(
    Layer.provide(OrchestrationEventStoreLive),
    Layer.provide(OrchestrationCommandReceiptRepositoryLive),
    Layer.provide(RepositoryIdentityResolverLive),
    Layer.provideMerge(persistenceLayer),
    Layer.provideMerge(serverConfigLayer),
    Layer.provideMerge(NodeServices.layer),
  );
  const runtime = ManagedRuntime.make(orchestrationLayer);
  const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
  const sql = await runtime.runPromise(Effect.service(SqlClient.SqlClient));
  const snapshotQuery = await runtime.runPromise(Effect.service(ProjectionSnapshotQuery));
  return {
    engine,
    sql,
    snapshotQuery,
    run: <A, E>(effect: Effect.Effect<A, E>) => runtime.runPromise(effect),
    dispose: () => runtime.dispose(),
  };
}

function now() {
  return "2026-01-01T00:00:00.000Z";
}

it("applies policy to the final operation, keeps receipt outcomes, and always admits Stop", async (test) => {
  const threadId = ThreadId.make("policy-thread");
  const instanceId = ProviderInstanceId.make("team");
  let catalog = testPolicyCatalog({
    operations: ["start"],
    when: [{ fact: "provider", op: "is", value: "codex" }],
  });
  let lookups = 0;
  const inTransaction: boolean[] = [];
  const system: Awaited<ReturnType<typeof createOrchestrationSystem>> =
    await createOrchestrationSystem(
      Layer.mergeAll(
        Layer.mock(BehaviorPlugins)({
          wake: () => {},
          current: () => {
            lookups++;
            return catalog;
          },
        }),
        Layer.mock(ProviderRegistry)({
          getProviders: Effect.gen(function* () {
            inTransaction.push(
              Option.isSome(yield* Effect.serviceOption(system.sql.transactionService)),
            );
            return [
              {
                instanceId,
                driver: ProviderDriverKind.make("codex"),
                enabled: true,
                installed: true,
                version: null,
                status: "ready" as const,
                auth: { status: "authenticated" as const },
                checkedAt: now(),
                models: [],
                slashCommands: [],
                skills: [],
              },
            ];
          }),
        }),
      ),
    );
  test.onTestFinished(system.dispose);
  const dispatch = (command: OrchestrationCommand) => system.run(system.engine.dispatch(command));
  await dispatch({
    type: "thread.create",
    commandId: CommandId.make("policy-create"),
    threadId,
    projectId: null,
    title: "Policy fixture",
    modelSelection: { instanceId, model: "test-model" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdAt: now(),
  });
  expect(lookups).toBe(0);
  const idleSteer = {
    type: "thread.turn.steer",
    commandId: CommandId.make("policy-idle-steer"),
    threadId,
    message: {
      messageId: asMessageId("test-prompt"),
      role: "user",
      text: "private",
      attachments: [],
    },
    createdAt: now(),
  } satisfies OrchestrationCommand;
  const detail = "policy-denied:test-policy";
  const before = await system.readModel();
  await expect(dispatch(idleSteer)).rejects.toMatchObject({
    _tag: "OrchestrationCommandInvariantError",
    detail,
  });
  expect(await system.readModel()).toEqual(before);
  expect(inTransaction).toEqual([false]);
  expect(
    await system.run(system.sql`
    SELECT status, error FROM orchestration_command_receipts
    WHERE command_id = ${idleSteer.commandId}`),
  ).toEqual([{ status: "rejected", error: detail }]);

  catalog = testPolicyCatalog({}, false);
  await expect(dispatch(idleSteer)).rejects.toMatchObject({
    _tag: "OrchestrationCommandPreviouslyRejectedError",
    detail,
  });
  expect(lookups).toBe(1);
  // A fresh command ID can retry the unsent draft with the original message ID.
  const retry = { ...idleSteer, commandId: CommandId.make("policy-retry") };
  const accepted = await dispatch(retry);
  catalog = testPolicyCatalog({
    operations: ["steer"],
    when: [{ fact: "instance", op: "is", value: instanceId }],
  });
  expect(await dispatch(retry)).toEqual(accepted);
  expect(lookups).toBe(2);
  await expect(
    dispatch({
      type: "thread.turn.start",
      commandId: CommandId.make("policy-active-send"),
      threadId,
      message: { ...idleSteer.message, messageId: asMessageId("private-follow-up") },
      runtimeMode: "full-access",
      interactionMode: "default",
      createdAt: now(),
    }),
  ).rejects.toMatchObject({ detail });
  await dispatch({
    type: "thread.turn.interrupt",
    commandId: CommandId.make("policy-stop"),
    threadId,
    createdAt: now(),
  });
  expect(lookups).toBe(3);
  expect(inTransaction).toEqual([false]);
  expect((await system.readModel()).threads[0]?.messages).toHaveLength(1);
});

it("rejects unprepared Cafe Secrets before queue and event admission", async (test) => {
  let acquisition: ReturnType<typeof createOrchestrationSystem> | undefined;
  test.onTestFinished(async () => {
    if (acquisition) await (await acquisition).dispose();
  });
  acquisition = createOrchestrationSystem();
  const system = await acquisition;
  const before = await system.readModel();
  await expect(
    system.run(
      system.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("unprepared-secret"),
        threadId: ThreadId.make("secret-chat"),
        message: {
          messageId: MessageId.make("unprepared-secret-message"),
          role: "user",
          text: "[sec:must-not-journal]",
          attachments: [],
        },
        runtimeMode: "full-access",
        interactionMode: "default",
        createdAt: "2026-11-10T00:00:00.000Z",
      }),
    ),
  ).rejects.toThrow("must be prepared");
  expect((await system.readModel()).snapshotSequence).toBe(before.snapshotSequence);
  for (const answers of [
    { password: "[sec:must-not-journal-answer]" },
    { nested: [true, { password: "[sec:must-not-journal-nested]" }] },
    { "[sec:must-not-journal-key]": "ordinary" },
  ]) {
    await expect(
      system.run(
        system.engine.dispatch({
          type: "thread.user-input.respond",
          commandId: CommandId.make("unprepared-secret-answer"),
          threadId: ThreadId.make("secret-chat"),
          requestId: ApprovalRequestId.make("secret-request"),
          answers,
          createdAt: now(),
        }),
      ),
    ).rejects.toThrow("must be prepared");
    expect((await system.readModel()).snapshotSequence).toBe(before.snapshotSequence);
  }
  for (const command of [
    {
      type: "thread.turn.start",
      commandId: CommandId.make("unprepared-title-seed"),
      threadId: ThreadId.make("secret-chat"),
      titleSeed: "[sec:must-not-journal-title-seed]",
      message: {
        messageId: MessageId.make("unprepared-title-seed-message"),
        role: "user",
        text: "ordinary text",
        attachments: [],
      },
      runtimeMode: "full-access",
      interactionMode: "default",
      createdAt: now(),
    },
    {
      type: "thread.create",
      commandId: CommandId.make("unprepared-create-title"),
      threadId: ThreadId.make("secret-chat"),
      projectId: null,
      title: "[sec:must-not-journal-create-title]",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-astra" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdAt: now(),
    },
    {
      type: "thread.meta.update",
      commandId: CommandId.make("unprepared-meta-title"),
      threadId: ThreadId.make("secret-chat"),
      title: "[sec:must-not-journal-meta-title]",
    },
    {
      type: "thread.async-question.answer",
      commandId: CommandId.make("unprepared-inline-answer"),
      threadId: ThreadId.make("secret-chat"),
      activityId: EventId.make("secret-question"),
      questionIndex: 0,
      answer: "[sec:must-not-journal-inline-answer]",
      messageId: MessageId.make("secret-inline-message"),
      noticeMessageId: MessageId.make("secret-inline-notice"),
      createdAt: now(),
    },
    {
      type: "thread.mcp-user-input.respond",
      commandId: CommandId.make("unprepared-mcp-answer"),
      threadId: ThreadId.make("secret-chat"),
      requestId: ApprovalRequestId.make("secret-request"),
      expectedRequestCreatedAt: now(),
      answers: { password: "[sec:must-not-journal-mcp-answer]" },
      action: "answered",
      noticeMessageId: MessageId.make("secret-mcp-notice"),
      createdAt: now(),
    },
  ] satisfies OrchestrationCommand[]) {
    await expect(system.run(system.engine.dispatch(command))).rejects.toThrow("must be prepared");
    expect((await system.readModel()).snapshotSequence).toBe(before.snapshotSequence);
  }
});

describe("durable inline question handling", () => {
  async function seedQuestions(
    system: Pick<Awaited<ReturnType<typeof createOrchestrationSystem>>, "run" | "engine">,
  ) {
    const threadId = ThreadId.make("persisted-question-thread");
    const activityId = EventId.make(`codex-async-questions:${"b".repeat(64)}`);
    await system.run(
      system.engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("persisted-question-create"),
        threadId,
        projectId: null,
        title: "Question fixture",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-astra" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdAt: now(),
      }),
    );
    await system.run(
      system.engine.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make("persisted-question-append"),
        threadId,
        activity: {
          id: activityId,
          createdAt: now(),
          tone: "info",
          kind: "provider.async-questions",
          summary: "Codex has questions",
          turnId: null,
          payload: {
            itemId: "persisted-question-item",
            questions: [
              { title: "Which route?", options: ["A", "B"] },
              { title: "Anything else?", options: [] },
            ],
          },
        },
        createdAt: now(),
      }),
    );
    const resolution = (id: string, questionIndexes: number[]): OrchestrationCommand => ({
      type: "thread.async-questions.resolve",
      commandId: CommandId.make(id),
      threadId,
      activityId,
      questionIndexes,
      createdAt: now(),
    });
    return { threadId, activityId, resolution };
  }

  it("checks the persisted answer target before recording a question, message or notice", async (test) => {
    const system = await createOrchestrationSystem(
      Layer.mock(BehaviorPlugins)({
        wake: () => {},
        current: () => testPolicyCatalog({ when: [{ fact: "model", op: "is", value: "updated" }] }),
      }),
    );
    test.onTestFinished(system.dispose);
    const { threadId, activityId } = await seedQuestions(system);
    // The command cache still has the original model. A second client
    // changed the projected settings before this answer was admitted.
    await system.run(system.sql`UPDATE projection_threads
      SET model_selection_json = json_set(model_selection_json, '$.model', 'updated')
      WHERE thread_id = ${threadId}`);
    const before = await system.readModel();
    await expect(
      system.run(
        system.engine.dispatch({
          type: "thread.async-question.answer",
          commandId: CommandId.make("policy-question"),
          threadId,
          activityId,
          questionIndex: 0,
          answer: "A",
          messageId: asMessageId("policy-answer"),
          noticeMessageId: asMessageId("policy-notice"),
          createdAt: now(),
        }),
      ),
    ).rejects.toMatchObject({ detail: "policy-denied:test-policy" });
    expect(await system.readModel()).toEqual(before);
  });

  it("atomically answers a cold saved question and refuses another client's stale answer", async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "cafe-mcp-question-answer-"));
    const first = await createPersistentOrchestrationSystem(
      path.join(baseDir, "state.sqlite"),
      baseDir,
    );
    let second: Awaited<ReturnType<typeof createPersistentOrchestrationSystem>> | undefined;
    try {
      const { threadId, activityId } = await seedQuestions(first);
      // Startup deliberately omits ordinary activity bodies. The answer must
      // re-read this exact saved item rather than treating a cold cache as a
      // missing question or authorizing another client's stale cached copy.
      second = await createPersistentOrchestrationSystem(
        path.join(baseDir, "state.sqlite"),
        baseDir,
      );
      const command: OrchestrationCommand = {
        type: "thread.async-question.answer",
        commandId: CommandId.make("mcp-cold-answer"),
        threadId,
        activityId,
        questionIndex: 0,
        answer: "A",
        messageId: MessageId.make("mcp-cold-answer-message"),
        noticeMessageId: MessageId.make("mcp-cold-answer-notice"),
        createdAt: now(),
      };
      const receipt = await second.run(second.engine.dispatch(command));
      expect(await second.run(second.engine.dispatch(command))).toEqual(receipt);
      const rejected = await first.run(
        Effect.exit(
          first.engine.dispatch({
            ...command,
            commandId: CommandId.make("mcp-stale-answer"),
            messageId: MessageId.make("mcp-stale-answer-message"),
          }),
        ),
      );
      expect(rejected._tag).toBe("Failure");
      // Another unhandled question cannot reuse the durable message identity
      // with different quoted content, even through this internal command.
      expect(
        (
          await first.run(
            Effect.exit(
              first.engine.dispatch({
                ...command,
                commandId: CommandId.make("mcp-answer-reused-message"),
                questionIndex: 1,
              }),
            ),
          )
        )._tag,
      ).toBe("Failure");
      const thread = (await second.run(second.snapshotQuery.getSnapshot())).threads[0]!;
      expect(thread.messages.map((message) => ({ id: message.id, text: message.text }))).toEqual([
        { id: "mcp-cold-answer-message", text: "> Which route?\n\nA" },
      ]);
      expect(thread.activities.find((entry) => entry.id === activityId)).toMatchObject({
        payload: { handledQuestionIndexes: [0] },
      });
      expect(
        thread.activities.filter((entry) => entry.kind === "mcp.question.resolved"),
      ).toMatchObject([
        {
          payload: {
            version: 2,
            source: "mcp",
            action: "answered",
            questionCount: 1,
            items: [
              {
                question: { id: `${activityId}:0`, header: "", question: "Which route?" },
                answer: "A",
              },
            ],
          },
        },
      ]);
      expect(
        (
          await first.run(first.sql<{ count: number }>`SELECT COUNT(*) AS count
        FROM orchestration_events WHERE command_id = 'mcp-stale-answer'`)
        )[0]?.count,
      ).toBe(0);
    } finally {
      await second?.dispose();
      await first.dispose();
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  });

  it("explicitly skips and clears asynchronous questions with atomic notices and no new turn", async () => {
    const system = await createOrchestrationSystem();
    try {
      const { threadId, activityId } = await seedQuestions(system);
      for (const [index, action] of [
        [0, "skipped"],
        [1, "cleared"],
      ] as const)
        await system.run(
          system.engine.dispatch({
            type: "thread.mcp-async-questions.resolve",
            commandId: CommandId.make(`mcp-${action}`),
            threadId,
            activityId,
            questionIndexes: [index],
            action,
            noticeMessageId: MessageId.make(`mcp-${action}-notice`),
            createdAt: now(),
          }),
        );
      const thread = (await system.run(system.snapshotQuery.getSnapshot())).threads[0]!;
      expect(thread.messages).toEqual([]);
      expect(thread.activities.find((entry) => entry.id === activityId)).toMatchObject({
        payload: { handledQuestionIndexes: [0, 1] },
      });
      expect(
        thread.activities
          .filter((entry) => entry.kind === "mcp.question.resolved")
          .map((entry) => entry.payload),
      ).toEqual([
        {
          version: 2,
          source: "mcp",
          action: "skipped",
          questionCount: 1,
          items: [
            {
              question: { id: `${activityId}:0`, header: "", question: "Which route?" },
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
              question: { id: `${activityId}:1`, header: "", question: "Anything else?" },
              disposition: "dismissed",
            },
          ],
        },
      ]);
      expect(
        (
          await system.run(system.sql<{ count: number }>`SELECT COUNT(*) AS count
        FROM orchestration_events WHERE event_type = 'thread.turn-start-requested'`)
        )[0]?.count,
      ).toBe(0);
    } finally {
      await system.dispose();
    }
  });

  it("rolls the answer and handled state back when its primary notice cannot commit", async () => {
    const system = await createOrchestrationSystem();
    try {
      const { threadId, activityId } = await seedQuestions(system);
      await system.run(system.sql`CREATE TRIGGER reject_mcp_notice
          BEFORE INSERT ON projection_thread_activities
          WHEN NEW.kind = 'mcp.question.resolved'
          BEGIN SELECT RAISE(ABORT, 'Synthetic notice commit refusal'); END`);
      const result = await system.run(
        Effect.exit(
          system.engine.dispatch({
            type: "thread.async-question.answer",
            commandId: CommandId.make("mcp-answer-rollback"),
            threadId,
            activityId,
            questionIndex: 0,
            answer: "A",
            messageId: MessageId.make("mcp-answer-rollback-message"),
            noticeMessageId: MessageId.make("mcp-answer-rollback-notice"),
            createdAt: now(),
          }),
        ),
      );
      expect(result._tag).toBe("Failure");
      const thread = (await system.run(system.snapshotQuery.getSnapshot())).threads[0]!;
      expect(thread.messages).toEqual([]);
      expect(
        thread.activities.find((entry) => entry.id === activityId)?.payload,
      ).not.toHaveProperty("handledQuestionIndexes");
      expect(thread.activities.some((entry) => entry.kind === "mcp.question.resolved")).toBe(false);
      expect(
        (
          await system.run(system.sql<{ count: number }>`SELECT COUNT(*) AS count
        FROM orchestration_events WHERE command_id = 'mcp-answer-rollback'`)
        )[0]?.count,
      ).toBe(0);
    } finally {
      await system.dispose();
    }
  });

  it("revalidates native question incarnation and keeps dispatch acknowledgement distinct from resolution", async () => {
    const system = await createOrchestrationSystem();
    try {
      const { threadId } = await seedQuestions(system);
      const requestId = ApprovalRequestId.make(" mcp-native-request ");
      await system.run(
        system.engine.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make("mcp-native-request-event"),
          threadId,
          activity: {
            id: EventId.make("mcp-native-request-event"),
            turnId: null,
            tone: "info",
            kind: "user-input.requested",
            summary: "Question",
            payload: {
              requestId,
              supportsUnanswered: true,
              questions: [
                { id: "__proto__", header: "Choice", question: "Which route?", options: [] },
                {
                  id: " route ",
                  header: " Exact header ",
                  question: " Exact wording? ",
                  options: [],
                },
              ],
            },
            createdAt: now(),
          },
          createdAt: now(),
        }),
      );
      await system.run(
        system.engine.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make("mcp-native-nonterminal-failure"),
          threadId,
          activity: {
            id: EventId.make("mcp-native-nonterminal-failure"),
            turnId: null,
            tone: "error",
            kind: "provider.user-input.respond.failed",
            summary: "Question response failed",
            payload: { requestId, detail: "Temporary response failure" },
            createdAt: now(),
          },
          createdAt: now(),
        }),
      );
      const pendingBefore = derivePendingQuestionRequests(
        (await system.run(system.snapshotQuery.getSnapshot())).threads[0]!.activities,
      ).find((request) => request.requestId === requestId);
      expect(pendingBefore).toBeDefined();
      const response: Extract<OrchestrationCommand, { type: "thread.mcp-user-input.respond" }> = {
        type: "thread.mcp-user-input.respond",
        commandId: CommandId.make("mcp-native-response"),
        threadId,
        requestId,
        expectedRequestCreatedAt: pendingBefore!.createdAt,
        answers: Object.fromEntries([
          ["__proto__", "A"],
          [" route ", " Exact answer "],
        ]),
        action: "answered",
        noticeMessageId: MessageId.make("mcp-native-notice"),
        createdAt: now(),
      };
      for (const invalid of [
        {
          ...response,
          commandId: CommandId.make("mcp-native-stale-incarnation"),
          expectedRequestCreatedAt: "2026-01-02T00:00:00.000Z",
        },
        { ...response, commandId: CommandId.make("mcp-native-incomplete"), answers: {} },
      ])
        expect((await system.run(Effect.exit(system.engine.dispatch(invalid))))._tag).toBe(
          "Failure",
        );
      await system.run(system.engine.dispatch(response));
      const thread = (await system.run(system.snapshotQuery.getSnapshot())).threads[0]!;
      expect(thread.activities.some((entry) => entry.kind === "mcp.question.resolved")).toBe(false);
      const [row] = await system.run(system.sql<{ payload: string }>`SELECT payload_json AS payload
        FROM orchestration_events WHERE command_id = ${response.commandId}`);
      expect(JSON.parse(row!.payload)).toMatchObject({
        requestId,
        mcpResponse: {
          requestCreatedAt: now(),
          noticeMessageId: "mcp-native-notice",
          action: "answered",
          questions: [
            { id: "__proto__", header: "Choice", question: "Which route?" },
            { id: " route ", header: " Exact header ", question: " Exact wording? " },
          ],
        },
      });
      const decodedEvent = Array.from(
        await system.run(system.engine.readEvents(0).pipe(Stream.runCollect)),
      ).find((event) => event.commandId === response.commandId);
      // Raw SQL bytes alone miss normalization on event-store decoding. The
      // actual replayed event must still address the exact opaque callback.
      expect(decodedEvent).toMatchObject({
        payload: {
          requestId,
          mcpResponse: {
            questions: [
              { id: "__proto__", header: "Choice", question: "Which route?" },
              { id: " route ", header: " Exact header ", question: " Exact wording? " },
            ],
          },
        },
      });
      const savedAnswers = (JSON.parse(row!.payload) as { answers: Record<string, string> })
        .answers;
      expect(Object.hasOwn(savedAnswers, "__proto__")).toBe(true);
      expect(savedAnswers["__proto__"]).toBe("A");
      expect(savedAnswers[" route "]).toBe(" Exact answer ");
      await system.run(
        system.engine.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make("mcp-native-resolved"),
          threadId,
          activity: {
            id: EventId.make("mcp-native-resolved"),
            turnId: null,
            tone: "info",
            kind: "user-input.resolved",
            summary: "Resolved",
            payload: { requestId, answers: response.answers },
            createdAt: now(),
          },
          createdAt: now(),
        }),
      );
      expect(
        (
          await system.run(
            Effect.exit(
              system.engine.dispatch({
                ...response,
                commandId: CommandId.make("mcp-native-after-resolution"),
              }),
            ),
          )
        )._tag,
      ).toBe("Failure");
    } finally {
      await system.dispose();
    }
  });

  it("refuses an oversized exact native receipt before admitting its response intent", async () => {
    const system = await createOrchestrationSystem();
    try {
      const { threadId } = await seedQuestions(system);
      const requestId = ApprovalRequestId.make("mcp-native-large-receipt");
      const activityId = EventId.make("mcp-native-large-receipt-request");
      const questions = Array.from({ length: 5 }, (_, index) => ({
        id: `q${index}`,
        header: index === 0 ? "文".repeat(7_000) : "H",
        question: "文".repeat(65_000),
        options: [],
      }));
      const answers = Object.fromEntries(
        questions.map((question, index) => [question.id, index === 0 ? "a".repeat(60_000) : "A"]),
      );
      const payload = { requestId, questions };
      // Both earlier storage and native-response guards admit these exact
      // inputs. Combining the full question text and answer exceeds the
      // receipt's independent 1 MiB UTF-8 budget; UTF-16 counts alone miss it.
      expect(Buffer.byteLength(serializeTestRows(payload), "utf8")).toBeLessThan(1_048_576);
      expect(
        Buffer.byteLength(serializeTestRows({ answers, unanswered: {} }), "utf8"),
      ).toBeLessThan(65_536);
      await system.run(
        system.engine.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make("mcp-native-large-request"),
          threadId,
          activity: {
            id: activityId,
            turnId: null,
            tone: "info",
            kind: "user-input.requested",
            summary: "Question",
            payload,
            createdAt: now(),
          },
          createdAt: now(),
        }),
      );
      const before = await system.readModel();
      const pendingBefore = derivePendingQuestionRequests(before.threads[0]!.activities).find(
        (request) => request.requestId === requestId,
      );
      expect(pendingBefore?.unsupportedReason).toBeNull();
      const commandId = CommandId.make("mcp-native-large-response");
      const result = await system.run(
        system.engine
          .dispatch({
            type: "thread.mcp-user-input.respond",
            commandId,
            threadId,
            requestId,
            expectedRequestCreatedAt: pendingBefore!.createdAt,
            answers,
            action: "answered",
            noticeMessageId: MessageId.make("mcp-native-large-notice"),
            createdAt: now(),
          })
          .pipe(Effect.match({ onSuccess: () => null, onFailure: (error) => error })),
      );
      expect(result).toMatchObject({
        _tag: "OrchestrationCommandInvariantError",
        detail: "The complete question and response are too large or invalid to record safely.",
      });
      const after = await system.readModel();
      expect(after.snapshotSequence).toBe(before.snapshotSequence);
      expect(after.threads[0]!.activities.find((activity) => activity.id === activityId)).toEqual(
        before.threads[0]!.activities.find((activity) => activity.id === activityId),
      );
      expect(
        after.threads[0]!.activities.some((activity) => activity.kind === "mcp.question.resolved"),
      ).toBe(false);
      expect(
        (
          await system.run(system.sql<{ count: number }>`SELECT COUNT(*) AS count
        FROM orchestration_events WHERE command_id = ${commandId}`)
        )[0]?.count,
      ).toBe(0);
    } finally {
      await system.dispose();
    }
  });

  it("resolves a saved question after it leaves the 500-activity command cache", async () => {
    const system = await createOrchestrationSystem();
    try {
      const { threadId, activityId, resolution } = await seedQuestions(system);
      for (let index = 0; index < 501; index++) {
        await system.run(
          system.engine.dispatch({
            type: "thread.activity.append",
            commandId: CommandId.make(`question-tail-${index}`),
            threadId,
            activity: {
              id: EventId.make(`question-tail-${index}`),
              createdAt: now(),
              tone: "info",
              kind: "context-window.updated",
              summary: "Usage fixture",
              turnId: null,
              payload: { usedTokens: index + 1 },
            },
            createdAt: now(),
          }),
        );
      }
      await system.run(system.engine.dispatch(resolution("skip-evicted-question", [1])));
      const snapshot = await system.readModel();
      expect(
        snapshot.threads[0]?.activities.find((entry) => entry.id === activityId),
      ).toMatchObject({
        payload: { handledQuestionIndexes: [1] },
      });
    } finally {
      await system.dispose();
    }
  });

  it("merges independent clients' handling instead of overwriting their stale cached indexes", async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "cafe-question-clients-"));
    const dbPath = path.join(baseDir, "questions.sqlite");
    const first = await createPersistentOrchestrationSystem(dbPath, baseDir);
    let second: Awaited<ReturnType<typeof createPersistentOrchestrationSystem>> | undefined;
    try {
      const { activityId, resolution } = await seedQuestions(first);
      second = await createPersistentOrchestrationSystem(dbPath, baseDir);
      await first.run(first.engine.dispatch(resolution("first-client-skip", [0])));
      await second.run(second.engine.dispatch(resolution("second-client-skip", [1])));
      // The first instance still caches only index 0. Repeating an explicit
      // resolution must preserve index 1 committed by the other instance.
      await first.run(first.engine.dispatch(resolution("first-client-repeat", [0])));
      const snapshot = await first.run(first.snapshotQuery.getSnapshot());
      expect(
        snapshot.threads[0]?.activities.find((entry) => entry.id === activityId),
      ).toMatchObject({
        payload: { handledQuestionIndexes: [0, 1] },
      });
    } finally {
      await second?.dispose();
      await first.dispose();
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  });

  it("rejects missing, foreign, wrong-kind, malformed, or oversized persisted questions while valid original remains cached", async () => {
    const system = await createOrchestrationSystem();
    try {
      const { activityId, threadId, resolution } = await seedQuestions(system);
      const variants = ["other-thread", "other-kind", "malformed", "oversized", "missing"] as const;
      for (const changed of variants) {
        if (changed === "missing")
          await system.run(system.sql`DELETE FROM projection_thread_activities
            WHERE activity_id = ${activityId}`);
        else if (changed === "other-thread")
          await system.run(system.sql`UPDATE projection_thread_activities
            SET thread_id = 'another-thread' WHERE activity_id = ${activityId}`);
        else if (changed === "other-kind")
          await system.run(system.sql`UPDATE projection_thread_activities
            SET kind = 'tool.completed' WHERE activity_id = ${activityId}`);
        else {
          const payload =
            changed === "malformed"
              ? "invalid JSON with private question text"
              : serializeTestRows({
                  questions: [{ title: "Which route?", options: [] }],
                  extra: "x".repeat(1_048_576),
                });
          await system.run(system.sql`UPDATE projection_thread_activities
            SET payload_json = ${payload} WHERE activity_id = ${activityId}`);
        }
        const command = resolution(`reject-${changed}-question`, [0]);
        const result = await system.run(Effect.exit(system.engine.dispatch(command)));
        expect(result._tag).toBe("Failure");
        expect(serializeTestRows(result)).not.toContain("private question text");
        const rows = await system.run(system.sql<{ count: number }>`
          SELECT COUNT(*) AS count FROM orchestration_events
          WHERE command_id = ${command.commandId}
        `);
        expect(rows[0]?.count).toBe(0);
        if (changed === "other-thread")
          await system.run(system.sql`UPDATE projection_thread_activities
            SET thread_id = ${threadId} WHERE activity_id = ${activityId}`);
        else if (changed === "other-kind")
          await system.run(system.sql`UPDATE projection_thread_activities
            SET kind = 'provider.async-questions' WHERE activity_id = ${activityId}`);
      }
    } finally {
      await system.dispose();
    }
  });

  it("merges clients' skips, survives restart and does not reopen on provider replay", async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "cafe-question-resolution-"));
    const dbPath = path.join(baseDir, "questions.sqlite");
    let system: Awaited<ReturnType<typeof createPersistentOrchestrationSystem>> | undefined;
    const threadId = ThreadId.make("question-handling-thread");
    const activity = {
      id: EventId.make(`codex-async-questions:${"a".repeat(64)}`),
      createdAt: now(),
      tone: "info" as const,
      kind: "provider.async-questions",
      summary: "Codex has questions",
      turnId: null,
      payload: {
        itemId: "question-item",
        questions: [
          { title: "Which route?", options: ["A", "B"] },
          { title: "Anything else?", options: [] },
        ],
      },
    };
    const append: OrchestrationCommand = {
      type: "thread.activity.append",
      commandId: CommandId.make(`provider-async-questions:${activity.id}`),
      threadId,
      activity,
      createdAt: now(),
    };
    try {
      system = await createPersistentOrchestrationSystem(dbPath, baseDir);
      await system.run(
        system.engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("question-thread-create"),
          threadId,
          projectId: null,
          title: "Question fixture",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-astra" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdAt: now(),
        }),
      );
      await system.run(system.engine.dispatch(append));
      const resolution = (id: string, indexes: number[]): OrchestrationCommand => ({
        type: "thread.async-questions.resolve",
        commandId: CommandId.make(id),
        threadId,
        activityId: activity.id,
        questionIndexes: indexes,
        createdAt: now(),
      });
      const first = resolution("client-a-skip", [0]);
      const receipt = await system.run(system.engine.dispatch(first));
      expect(await system.run(system.engine.dispatch(first))).toEqual(receipt);
      const invalid = await system.run(
        Effect.exit(system.engine.dispatch(resolution("invalid-skip", [2]))),
      );
      expect(invalid._tag).toBe("Failure");
      const snapshot = await system.run(system.snapshotQuery.getSnapshot());
      expect(snapshot.threads[0]?.activities).toHaveLength(1);
      expect(snapshot.threads[0]?.activities[0]).toMatchObject({
        ...activity,
        payload: { ...activity.payload, handledQuestionIndexes: [0] },
      });
      await system.dispose();
      system = await createPersistentOrchestrationSystem(dbPath, baseDir);
      // The original deterministic ingest receipt wins even when its provider
      // replays the unhandled source item after reconnecting.
      await system.run(system.engine.dispatch(append));
      const reopened = await system.run(system.snapshotQuery.getSnapshot());
      expect(reopened.threads[0]?.activities).toEqual(snapshot.threads[0]?.activities);
      // The transcript still offers the second question after a backend
      // restart, while the command cache deliberately starts without activity.
      await system.run(system.engine.dispatch(resolution("client-b-skip-after-restart", [1])));
      const resolved = await system.run(system.snapshotQuery.getSnapshot());
      expect(resolved.threads[0]?.activities[0]).toMatchObject({
        ...activity,
        payload: { ...activity.payload, handledQuestionIndexes: [0, 1] },
      });
    } finally {
      await system?.dispose();
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  });
});

describe("OrchestrationEngine scheduled admission transaction", () => {
  const threadId = ThreadId.make("scheduled-engine-thread");
  const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-astra" };

  async function createScheduledSystem(plugins?: Layer.Layer<BehaviorPlugins>) {
    const system = await createOrchestrationSystem(plugins);
    await system.run(
      system.engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("scheduled-create"),
        threadId,
        projectId: null,
        title: "Scheduled fixture",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdAt: now(),
      }),
    );
    const command = await system.run(
      seedScheduledFollowUp(system.sql, { threadId, modelSelection }),
    );
    return { ...system, command };
  }

  for (const change of ["enable", "disable"] as const) {
    it(`recaptures policy after a concurrent ${change} before admitting a schedule`, async (test) => {
      const initial = testPolicyCatalog({}, change === "disable");
      const changed = { ...testPolicyCatalog({}, change === "enable"), generation: 1 };
      let reads = 0;
      const system = await createScheduledSystem(
        Layer.mock(BehaviorPlugins)({
          wake: () => {},
          current: () => (++reads === 1 ? initial : changed),
        }),
      );
      test.onTestFinished(system.dispose);
      // Reproduce the publication gap. The writer sees the committed
      // generation while the in-memory catalog still reports the old one.
      await system.run(system.sql`UPDATE behavior_plugin_registry SET generation = 1`);
      const send = system.run(system.engine.dispatch(system.command));
      if (change === "enable") {
        await expect(send).rejects.toMatchObject({ detail: "policy-denied:test-policy" });
      } else {
        await send;
      }
      expect(reads).toBe(2);
      const [run] = await system.run(system.sql`
        SELECT state, intent_sequence FROM scheduled_followup_runs
        WHERE id = ${system.command.scheduledFollowUp!.runId}`);
      expect(run).toEqual(
        change === "enable"
          ? { state: "waiting", intent_sequence: null }
          : { state: "dispatching", intent_sequence: expect.any(Number) },
      );
      expect((await system.readModel()).threads[0]?.messages).toHaveLength(
        change === "enable" ? 0 : 1,
      );
    });
  }

  it("bounds churn retries without poisoning the original command ID", async (test) => {
    const catalog = testPolicyCatalog({}, false);
    let generation = 0;
    let reads = 0;
    const system = await createScheduledSystem(
      Layer.mock(BehaviorPlugins)({
        wake: () => {},
        current: () => {
          reads++;
          return { ...catalog, generation };
        },
      }),
    );
    test.onTestFinished(system.dispose);
    await system.run(system.sql`UPDATE behavior_plugin_registry SET generation = 1`);
    await expect(system.run(system.engine.dispatch(system.command))).rejects.toMatchObject({
      _tag: "OrchestrationPolicyChangedError",
    });
    expect(reads).toBe(3);
    expect(
      await system.run(system.sql`
      SELECT status FROM orchestration_command_receipts WHERE command_id = ${system.command.commandId}`),
    ).toEqual([]);
    generation = 1;
    await system.run(system.engine.dispatch(system.command));
    expect((await system.readModel()).threads[0]?.messages).toHaveLength(1);
  });

  it("does not acknowledge a policy refusal until its receipt is durable", async (test) => {
    const system = await createScheduledSystem(
      Layer.mock(BehaviorPlugins)({ wake: () => {}, current: () => testPolicyCatalog() }),
    );
    test.onTestFinished(system.dispose);
    await system.run(system.sql`
      CREATE TRIGGER fail_denial BEFORE INSERT ON orchestration_command_receipts
      WHEN NEW.status = 'rejected' BEGIN SELECT RAISE(ABORT, 'synthetic write failure'); END`);
    await expect(system.run(system.engine.dispatch(system.command))).rejects.toMatchObject({
      _tag: "PersistenceSqlError",
    });
    await system.run(system.sql`DROP TRIGGER fail_denial`);
    await expect(system.run(system.engine.dispatch(system.command))).rejects.toMatchObject({
      _tag: "OrchestrationCommandInvariantError",
      detail: "policy-denied:test-policy",
    });
    await expect(system.run(system.engine.dispatch(system.command))).rejects.toMatchObject({
      _tag: "OrchestrationCommandPreviouslyRejectedError",
      detail: "policy-denied:test-policy",
    });
    expect(
      await system.run(system.sql`
      SELECT state, intent_sequence FROM scheduled_followup_runs
      WHERE id = ${system.command.scheduledFollowUp!.runId}`),
    ).toEqual([{ state: "waiting", intent_sequence: null }]);
  });

  it("commits a claim, exact intent and receipt together and deduplicates receipt retries", async () => {
    const system = await createScheduledSystem();
    try {
      const receipt = await system.run(system.engine.dispatch(system.command));
      expect(await system.run(system.engine.dispatch(system.command))).toEqual(receipt);
      const rows = await system.run(system.sql<{ state: string; intent_sequence: number }>`
        SELECT state, intent_sequence FROM scheduled_followup_runs
        WHERE id = ${system.command.scheduledFollowUp!.runId}`);
      expect(rows).toEqual([{ state: "dispatching", intent_sequence: receipt.sequence }]);
      const [count] = await system.run(system.sql<{ n: number }>`
        SELECT COUNT(*) AS n FROM orchestration_events WHERE command_id = ${system.command.commandId}`);
      expect(count?.n).toBe(2);
    } finally {
      await system.dispose();
    }
  });

  it("rejects mismatched schedule run, state, revision, or account without consuming occurrence", async () => {
    const system = await createScheduledSystem();
    try {
      const guard = system.command.scheduledFollowUp!;
      for (const variant of ["run identity", "paused", "revision", "account"] as const) {
        const nextCommandId = CommandId.make(`${system.command.commandId}:${variant}`);
        await system.run(
          system.sql`UPDATE scheduled_followup_runs SET command_id = ${nextCommandId} WHERE id = ${guard.runId}`,
        );
        if (variant === "paused")
          await system.run(
            system.sql`UPDATE scheduled_followups SET state = 'paused' WHERE id = ${guard.scheduleId}`,
          );
        if (variant === "revision")
          await system.run(
            system.sql`UPDATE scheduled_followups SET revision = 2 WHERE id = ${guard.scheduleId}`,
          );
        if (variant === "account")
          await system.run(
            system.sql`UPDATE scheduled_followups SET authorized_instance_id = 'other' WHERE id = ${guard.scheduleId}`,
          );
        const command = {
          ...system.command,
          commandId: nextCommandId,
          ...(variant === "run identity"
            ? { scheduledFollowUp: { ...guard, runId: crypto.randomUUID() } }
            : {}),
        };
        await expect(system.run(system.engine.dispatch(command))).rejects.toThrow(
          "Scheduled follow-up authorization no longer matches this chat.",
        );
        const [run] = await system.run(
          system.sql<{
            state: string;
          }>`SELECT state FROM scheduled_followup_runs WHERE id = ${guard.runId}`,
        );
        expect(run?.state).toBe("waiting");
        expect((await system.readModel()).threads[0]?.messages).toHaveLength(0);
        if (variant === "paused")
          await system.run(
            system.sql`UPDATE scheduled_followups SET state = 'active' WHERE id = ${guard.scheduleId}`,
          );
        if (variant === "revision")
          await system.run(
            system.sql`UPDATE scheduled_followups SET revision = 1 WHERE id = ${guard.scheduleId}`,
          );
      }
    } finally {
      await system.dispose();
    }
  });

  it("rolls back the conditional claim when newer interactive work wins the engine queue", async () => {
    const system = await createScheduledSystem();
    try {
      await system.run(
        system.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("interactive-wins"),
          threadId,
          message: {
            messageId: asMessageId("interactive-wins"),
            role: "user",
            text: "User work",
            attachments: [],
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          createdAt: now(),
        }),
      );
      await expect(system.run(system.engine.dispatch(system.command))).rejects.toThrow(
        "Scheduled follow-up is waiting for an idle chat.",
      );
      const [run] = await system.run(system.sql<{ state: string; intent_sequence: number | null }>`
        SELECT state, intent_sequence FROM scheduled_followup_runs WHERE id = ${system.command.scheduledFollowUp!.runId}`);
      expect(run).toEqual({ state: "waiting", intent_sequence: null });
      const messages = (await system.readModel()).threads[0]?.messages;
      expect(messages).toHaveLength(1);
      expect(messages?.[0]?.text).toBe("User work");
    } finally {
      await system.dispose();
    }
  });

  it("keeps a one-run model override out of the persisted thread defaults", async () => {
    const system = await createScheduledSystem();
    try {
      await system.run(
        system.engine.dispatch({
          ...system.command,
          modelSelection: {
            ...modelSelection,
            model: "gpt-6.1-sol",
            options: [{ id: "reasoningEffort", value: "medium" }],
          },
        }),
      );
      expect((await system.readModel()).threads[0]?.modelSelection).toEqual(modelSelection);
    } finally {
      await system.dispose();
    }
  });

  it("rejects cross-process SQL busy evidence despite its idle local read model", async () => {
    const system = await createScheduledSystem();
    try {
      const guard = system.command.scheduledFollowUp!;
      const variants = [
        "approval count",
        "input count",
        "approval row",
        "SQL session",
        "other schedule",
        "latest turn",
      ] as const;
      for (const variant of variants) {
        const nextCommandId = CommandId.make(`${system.command.commandId}:${variant}`);
        await system.run(
          system.sql`UPDATE scheduled_followup_runs SET command_id = ${nextCommandId} WHERE id = ${guard.runId}`,
        );
        if (variant === "approval count")
          await system.run(
            system.sql`UPDATE projection_threads SET pending_approval_count = 1 WHERE thread_id = ${threadId}`,
          );
        if (variant === "input count")
          await system.run(
            system.sql`UPDATE projection_threads SET pending_user_input_count = 1 WHERE thread_id = ${threadId}`,
          );
        if (variant === "approval row")
          await system.run(system.sql`INSERT INTO projection_pending_approvals
          (request_id,thread_id,turn_id,status,decision,created_at,resolved_at)
          VALUES ('scheduled-approval',${threadId},NULL,'pending',NULL,${now()},NULL)`);
        if (variant === "SQL session")
          await system.run(system.sql`INSERT INTO projection_thread_sessions
          (thread_id,status,provider_name,active_turn_id,last_error,updated_at,runtime_mode)
          VALUES (${threadId},'starting','codex',NULL,NULL,${now()},'approval-required')`);
        let otherRunId: string | undefined;
        if (variant === "other schedule") {
          const other = await system.run(
            seedScheduledFollowUp(system.sql, { threadId, modelSelection }),
          );
          otherRunId = other.scheduledFollowUp!.runId;
          await system.run(
            system.sql`UPDATE scheduled_followup_runs SET state = 'dispatching' WHERE id = ${otherRunId}`,
          );
        }
        if (variant === "latest turn") {
          await system.run(system.sql`INSERT INTO projection_turns
            (thread_id,turn_id,state,requested_at,checkpoint_files_json)
            VALUES (${threadId},'scheduled-latest-turn','running',${now()},'[]')`);
          await system.run(
            system.sql`UPDATE projection_threads SET latest_turn_id = 'scheduled-latest-turn' WHERE thread_id = ${threadId}`,
          );
        }
        await expect(
          system.run(
            system.engine.dispatch({
              ...system.command,
              commandId: nextCommandId,
            }),
          ),
        ).rejects.toThrow("Scheduled follow-up is waiting for an idle chat.");
        const [run] = await system.run(system.sql<{
          state: string;
          intent_sequence: number | null;
        }>`
          SELECT state, intent_sequence FROM scheduled_followup_runs WHERE id = ${guard.runId}`);
        expect(run).toEqual({ state: "waiting", intent_sequence: null });
        const [messageCount] = await system.run(system.sql<{
          count: number;
        }>`SELECT COUNT(*) AS count
          FROM projection_thread_messages WHERE message_id = ${system.command.message.messageId}`);
        expect(messageCount?.count).toBe(0);
        if (variant === "approval count")
          await system.run(
            system.sql`UPDATE projection_threads SET pending_approval_count = 0 WHERE thread_id = ${threadId}`,
          );
        if (variant === "input count")
          await system.run(
            system.sql`UPDATE projection_threads SET pending_user_input_count = 0 WHERE thread_id = ${threadId}`,
          );
        if (variant === "approval row")
          await system.run(
            system.sql`DELETE FROM projection_pending_approvals WHERE request_id = 'scheduled-approval'`,
          );
        if (variant === "SQL session")
          await system.run(
            system.sql`DELETE FROM projection_thread_sessions WHERE thread_id = ${threadId}`,
          );
        if (variant === "other schedule" && otherRunId)
          await system.run(
            system.sql`UPDATE scheduled_followup_runs SET state = 'completed' WHERE id = ${otherRunId}`,
          );
      }
    } finally {
      await system.dispose();
    }
  });

  it("rejects an account-preserving SQL model edit hidden from the local command snapshot", async () => {
    const system = await createScheduledSystem();
    try {
      await system.run(
        system.sql`UPDATE projection_threads SET model_selection_json = ${serializeTestRows({ ...modelSelection, model: "new-human-selection" })} WHERE thread_id = ${threadId}`,
      );
      await expect(system.run(system.engine.dispatch(system.command))).rejects.toThrow(
        "Scheduled follow-up authorization no longer matches this chat.",
      );
      const [run] = await system.run(
        system.sql<{
          state: string;
        }>`SELECT state FROM scheduled_followup_runs WHERE id = ${system.command.scheduledFollowUp!.runId}`,
      );
      expect(run?.state).toBe("waiting");
    } finally {
      await system.dispose();
    }
  });
});

describe("OrchestrationEngine accepted failed-root association", () => {
  it.each([
    "accepted",
    "observed timing",
    "Stop",
    "replacement accepted",
    "replacement wrong native commitment",
  ] as const)(
    "requires the exact immutable intent/attempt/receipt and pending-message join: %s",
    async (variant) => {
      const system = await createOrchestrationSystem();
      const threadId = ThreadId.make("failed-root-association-thread");
      const account = ProviderInstanceId.make("codex");
      const runtimeId = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000142");
      const replacementRuntimeId = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000143");
      const isReplacement = variant.startsWith("replacement ");
      const acceptedRuntimeId = isReplacement ? replacementRuntimeId : runtimeId;
      const nativeConversationCommitment = "a".repeat(64);
      const previousTurnId = TurnId.make("failed-root-A");
      const turnId = TurnId.make("accepted-failed-root-B");
      const messageId = MessageId.make("accepted-recovery-message");
      const failedAt = "2026-01-01T00:00:02.000Z";
      const requestedAt = "2026-01-01T00:00:03.000Z";
      const observedStartedAt = "2026-01-01T00:00:04.000Z";
      const observedCompletedAt = "2026-01-01T00:00:05.000Z";
      const completedAt = "2026-01-01T00:00:06.000Z";
      const modelSelection = { instanceId: account, model: "gpt-6-astra" };
      const dispatch = (command: OrchestrationCommand) =>
        system.run(system.engine.dispatch(command));
      const start = (
        id: string,
        createdAt: string,
      ): Extract<OrchestrationCommand, { type: "thread.turn.start" }> => ({
        type: "thread.turn.start",
        commandId: CommandId.make(id),
        threadId,
        message: {
          messageId: MessageId.make(id),
          role: "user",
          text: "Continue the work.",
          attachments: [],
        },
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdAt,
      });
      const session = {
        threadId,
        providerName: "codex",
        providerInstanceId: account,
        subagentRuntimeId: runtimeId,
        runtimeMode: "full-access" as const,
        status: "running" as const,
        activeTurnId: previousTurnId,
        lastError: null,
        updatedAt: now(),
      };
      try {
        await dispatch({
          type: "thread.create",
          commandId: CommandId.make("association-create"),
          threadId,
          projectId: null,
          title: "Association",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdAt: now(),
        });
        await dispatch(start("association-human-intent", now()));
        await dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("provider:association-A-start"),
          threadId,
          session,
          createdAt: now(),
        });
        await dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("provider:association-A-failed"),
          threadId,
          session: {
            ...session,
            status: "error",
            activeTurnId: null,
            lastError: "Root failed.",
            updatedAt: failedAt,
          },
          createdAt: failedAt,
        });
        await dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("provider:association-A-available"),
          threadId,
          session: {
            ...session,
            status: "ready",
            activeTurnId: null,
            lastError: "Root failed.",
            updatedAt: failedAt,
          },
          createdAt: failedAt,
        });
        const markerId = "server:association-root-failed";
        const marker = await dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make(markerId),
          threadId,
          activity: {
            id: EventId.make(markerId),
            kind: "runtime.warning",
            tone: "info",
            summary: "Recovery",
            turnId: previousTurnId,
            payload: buildCodexTransientFailureMarkerPayload({
              providerInstanceId: account,
              subagentRuntimeId: runtimeId,
              sessionUpdatedAt: failedAt,
            }),
            createdAt: failedAt,
          },
          createdAt: failedAt,
        });
        const recovery = {
          sourceEventSequence: marker.sequence,
          turnId: previousTurnId,
          sessionUpdatedAt: failedAt,
          codexTransientFailure: {
            providerInstanceId: account,
            subagentRuntimeId: runtimeId,
            chainSourceEventSequence: marker.sequence,
            retryAttempt: 0,
          },
        };
        const intent = await dispatch({
          ...start("server:association-recovery-intent", requestedAt),
          message: {
            messageId,
            role: "user",
            text: "Continue after the transient failure.",
            attachments: [],
          },
          runtimeRecovery: recovery,
        });
        const attemptId = `server:runtime-recovery-attempt:${intent.sequence}`;
        await dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make(attemptId),
          threadId,
          activity: {
            id: EventId.make(attemptId),
            kind: "runtime.warning",
            tone: "info",
            summary: "Attempt",
            turnId: previousTurnId,
            payload: {
              recovery: "codex-transient-continuation-attempted",
              sourceEventSequence: marker.sequence,
              attemptOwnerId: "immutable-winning-owner",
              ...(isReplacement
                ? {
                    providerInstanceId: account,
                    subagentRuntimeId: runtimeId,
                    nativeConversationCommitment,
                  }
                : {}),
            },
            createdAt: requestedAt,
          },
          createdAt: requestedAt,
        });
        const receiptId = codexTransientAcceptanceCommandId(threadId, turnId);
        await dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make(receiptId),
          threadId,
          activity: {
            id: EventId.make(receiptId),
            kind: "runtime.warning",
            tone: "info",
            summary: "Accepted",
            turnId,
            payload: {
              recovery: "codex-transient-continuation-accepted",
              recoveryIntentSequence: intent.sequence,
              attemptOwnerId: "immutable-winning-owner",
              providerInstanceId: account,
              subagentRuntimeId: acceptedRuntimeId,
              ...(isReplacement
                ? {
                    previousSubagentRuntimeId: runtimeId,
                    nativeConversationCommitment:
                      variant === "replacement wrong native commitment"
                        ? "b".repeat(64)
                        : nativeConversationCommitment,
                  }
                : {}),
            },
            createdAt: completedAt,
          },
          createdAt: completedAt,
        });
        if (variant === "observed timing") {
          await dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("provider:association-B-start"),
            threadId,
            session: {
              ...session,
              subagentRuntimeId: acceptedRuntimeId,
              activeTurnId: turnId,
              updatedAt: observedStartedAt,
            },
            createdAt: observedStartedAt,
          });
          await dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("provider:association-B-fail"),
            threadId,
            session: {
              ...session,
              subagentRuntimeId: acceptedRuntimeId,
              status: "error",
              activeTurnId: null,
              lastError: "Continuation failed.",
              updatedAt: observedCompletedAt,
            },
            createdAt: observedCompletedAt,
          });
        }
        if (variant === "Stop")
          await dispatch({
            type: "thread.session.stop",
            commandId: CommandId.make("client:association-stop"),
            threadId,
            createdAt: completedAt,
          });
        const before = await system.readModel();
        const current = before.threads[0]!;
        const command: Extract<OrchestrationCommand, { type: "thread.session.set" }> = {
          type: "thread.session.set",
          commandId: CommandId.make("server:association-B-terminal"),
          threadId,
          expectedSessionLifecycle: sessionLifecycleSnapshot(current.session),
          expectedSubagentRuntimeId: current.session?.subagentRuntimeId ?? runtimeId,
          codexFailedRoot: {
            turnId,
            previousTurnId,
            messageId,
            intentSequence: intent.sequence,
            requestedAt,
            completedAt,
          },
          session: {
            ...current.session!,
            subagentRuntimeId: acceptedRuntimeId,
            status: "ready",
            activeTurnId: null,
            lastError: "Continuation failed.",
            updatedAt: completedAt,
          },
          createdAt: completedAt,
        };
        if (variant === "accepted") {
          await expect(
            dispatch({
              ...command,
              commandId: CommandId.make("server:association-B-wrong-message"),
              codexFailedRoot: {
                ...command.codexFailedRoot!,
                messageId: MessageId.make("unrelated-message"),
              },
            }),
          ).rejects.toThrow("Codex failed-root acceptance is no longer authorized.");
        }
        const observedTiming = variant === "observed timing";
        if (
          variant === "accepted" ||
          variant === "observed timing" ||
          variant === "replacement accepted"
        ) {
          await dispatch(command);
          const after = await system.readModel();
          expect(after.threads[0]?.latestTurn).toMatchObject({
            turnId,
            state: "error",
            requestedAt,
            startedAt: observedTiming ? observedStartedAt : null,
            completedAt: observedTiming ? observedCompletedAt : completedAt,
          });
          expect(after.threads[0]?.session).toMatchObject({ status: "ready", activeTurnId: null });
          const [row] = await system.run(system.sql<{
            pendingMessageId: string;
            startedAt: string | null;
            completedAt: string;
            state: string;
          }>`
            SELECT pending_message_id AS "pendingMessageId", started_at AS "startedAt", completed_at AS "completedAt", state FROM projection_turns WHERE thread_id = ${threadId} AND turn_id = ${turnId}`);
          expect(row).toEqual({
            pendingMessageId: messageId,
            state: "error",
            startedAt: observedTiming ? observedStartedAt : null,
            completedAt: observedTiming ? observedCompletedAt : completedAt,
          });
          const [old] = await system.run(
            system.sql<{
              completedAt: string;
            }>`SELECT completed_at AS "completedAt" FROM projection_turns WHERE thread_id = ${threadId} AND turn_id = ${previousTurnId}`,
          );
          expect(old?.completedAt).toBe(failedAt);
          const sequence = after.snapshotSequence;
          await dispatch(command);
          expect((await system.readModel()).snapshotSequence).toBe(sequence);
        } else {
          await expect(dispatch(command)).rejects.toThrow(
            "Codex failed-root acceptance is no longer authorized.",
          );
          expect((await system.readModel()).snapshotSequence).toBe(before.snapshotSequence);
          expect((await system.readModel()).threads[0]?.session).toEqual(current.session);
          const [row] = await system.run(
            system.sql<{
              count: number;
            }>`SELECT COUNT(*) AS count FROM projection_turns WHERE thread_id = ${threadId} AND turn_id = ${turnId}`,
          );
          expect(row?.count).toBe(0);
        }
      } finally {
        await system.dispose();
      }
    },
  );
});

describe("OrchestrationEngine startup-failure admission", () => {
  it.each(["accepted", "session-stop", "newer-start"] as const)(
    "binds failure projection to the exact latest intent: %s",
    async (variant) => {
      const system = await createOrchestrationSystem();
      const threadId = ThreadId.make("startup-failure-thread");
      const projectId = asProjectId("startup-failure-project");
      const modelSelection = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-6-astra",
      };
      const dispatch = (command: OrchestrationCommand) =>
        system.run(system.engine.dispatch(command));
      try {
        await dispatch({
          type: "project.create",
          commandId: CommandId.make("startup-failure-project"),
          projectId,
          title: "Startup failure",
          workspaceRoot: process.cwd(),
          defaultModelSelection: modelSelection,
          createdAt: now(),
        });
        await dispatch({
          type: "thread.create",
          commandId: CommandId.make("startup-failure-thread"),
          threadId,
          projectId,
          title: "Startup failure",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdAt: now(),
        });
        const start = (suffix: string): OrchestrationCommand => ({
          type: "thread.turn.start",
          commandId: CommandId.make(`startup-failure-${suffix}`),
          threadId,
          message: {
            messageId: asMessageId(`startup-failure-message-${suffix}`),
            role: "user",
            text: "Start this task.",
            attachments: [],
          },
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          createdAt: now(),
        });
        const expectedSequence = (await dispatch(start("first"))).sequence;
        const observedSession = (await system.readModel()).threads[0]?.session ?? null;
        if (variant === "session-stop") {
          const stopped = await dispatch({
            type: "thread.session.stop",
            commandId: CommandId.make("startup-failure-stop"),
            threadId,
            createdAt: now(),
          });
          expect((await system.readModel()).threads[0]?.session ?? null).toEqual(observedSession);
          const stopSeqResult = await system.run(
            system.engine
              .dispatch({
                type: "thread.session.set",
                commandId: CommandId.make("server:startup-failure-stop-seq"),
                threadId,
                session: {
                  threadId,
                  status: "error",
                  providerName: "codex",
                  providerInstanceId: modelSelection.instanceId,
                  runtimeMode: "full-access",
                  activeTurnId: null,
                  lastError: "Provider did not start.",
                  updatedAt: now(),
                },
                expectedSessionLifecycle: sessionLifecycleSnapshot(observedSession),
                expectedTurnStartIntentSequence: stopped.sequence,
                createdAt: now(),
              })
              .pipe(Effect.match({ onSuccess: () => null, onFailure: (error) => error })),
          );
          expect(stopSeqResult).toMatchObject({
            _tag: "OrchestrationCommandInvariantError",
            detail: SESSION_LIFECYCLE_SUPERSEDED,
          });
        } else if (variant === "newer-start") {
          await dispatch(start("newer"));
          expect((await system.readModel()).threads[0]?.session ?? null).toEqual(observedSession);
        } else {
          for (const [label, badSequence] of [
            ["wrong-sequence", expectedSequence - 1],
            ["missing-intent", 0],
          ] as const) {
            const rejected = await system.run(
              system.engine
                .dispatch({
                  type: "thread.session.set",
                  commandId: CommandId.make(`server:startup-failure-${label}`),
                  threadId,
                  session: {
                    threadId,
                    status: "error",
                    providerName: "codex",
                    providerInstanceId: modelSelection.instanceId,
                    runtimeMode: "full-access",
                    activeTurnId: null,
                    lastError: "Provider did not start.",
                    updatedAt: now(),
                  },
                  expectedSessionLifecycle: sessionLifecycleSnapshot(observedSession),
                  expectedTurnStartIntentSequence: badSequence,
                  createdAt: now(),
                })
                .pipe(Effect.match({ onSuccess: () => null, onFailure: (error) => error })),
            );
            expect(rejected).toMatchObject({
              _tag: "OrchestrationCommandInvariantError",
              detail: SESSION_LIFECYCLE_SUPERSEDED,
            });
          }
        }
        const before = await system.readModel();
        const command: Extract<OrchestrationCommand, { type: "thread.session.set" }> = {
          type: "thread.session.set",
          commandId: CommandId.make("server:startup-failure"),
          threadId,
          session: {
            threadId,
            status: "error",
            providerName: "codex",
            providerInstanceId: modelSelection.instanceId,
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: "Provider did not start.",
            updatedAt: now(),
          },
          expectedSessionLifecycle: sessionLifecycleSnapshot(observedSession),
          expectedTurnStartIntentSequence: expectedSequence,
          createdAt: now(),
        };
        const result = await system.run(
          system.engine
            .dispatch(command)
            .pipe(Effect.match({ onSuccess: () => null, onFailure: (error) => error })),
        );
        const after = await system.readModel();
        const events = await system.run(
          system.engine.readEvents(before.snapshotSequence).pipe(Stream.runCollect),
        );
        if (variant === "accepted") {
          expect(result).toBeNull();
          expect(after.threads[0]?.session?.status).toBe("error");
          expect(events).toHaveLength(1);
          expect(events[0]?.type).toBe("thread.session-set");
          expect(events[0]?.payload).not.toHaveProperty("expectedTurnStartIntentSequence");
        } else {
          expect(result).toMatchObject({
            _tag: "OrchestrationCommandInvariantError",
            detail: SESSION_LIFECYCLE_SUPERSEDED,
          });
          expect(events).toHaveLength(0);
          expect(after.threads[0]?.session).toEqual(before.threads[0]?.session);
          expect(after.snapshotSequence).toBe(before.snapshotSequence);
          const replay = await system.run(
            system.engine
              .dispatch(command)
              .pipe(Effect.match({ onSuccess: () => null, onFailure: (error) => error })),
          );
          expect(replay?._tag).toBe("OrchestrationCommandPreviouslyRejectedError");
          expect(replay && isSupersededSessionLifecycle(replay)).toBe(true);
          expect((await system.readModel()).snapshotSequence).toBe(before.snapshotSequence);
        }
      } finally {
        await system.dispose();
      }
    },
  );
});

async function createWatchFixture() {
  const system = await createOrchestrationSystem();
  const threadId = ThreadId.make("unscoped-watch-thread");
  const session = {
    threadId,
    status: "ready" as const,
    providerName: "codex" as const,
    providerInstanceId: ProviderInstanceId.make("codex"),
    subagentRuntimeId: SubagentRuntimeId.make("00000000-0000-4000-8000-000000000143"),
    runtimeMode: "full-access" as const,
    activeTurnId: null,
    lastError: null,
    updatedAt: now(),
  };
  const dispatch = (command: OrchestrationCommand) => system.run(system.engine.dispatch(command));
  await dispatch({
    type: "thread.create",
    commandId: CommandId.make("unscoped-watch-create"),
    threadId,
    projectId: null,
    title: "Unscoped watch",
    modelSelection: { instanceId: session.providerInstanceId, model: "gpt-6-astra" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdAt: now(),
  });
  await dispatch({
    type: "thread.session.set",
    commandId: CommandId.make("server:unscoped-watch-ready"),
    threadId,
    session,
    createdAt: now(),
  });
  const command: Extract<OrchestrationCommand, { type: "thread.session.set" }> = {
    type: "thread.session.set",
    commandId: CommandId.make("server:unscoped-watch-error"),
    threadId,
    session: { ...session, status: "error", lastError: "Provider thread error" },
    expectedSessionLifecycle: sessionLifecycleSnapshot(session),
    expectedSubagentRuntimeId: session.subagentRuntimeId,
    requiresNoPendingTurnStart: true,
    createdAt: now(),
  };
  // Seed only isolated in-memory projection state. The dispatch-race
  // ingestion fixture separately creates the automatic continuation through
  // its durable command; here the test focuses on this exact atomic guard.
  const seedTurn = (
    input: {
      threadId?: ThreadId;
      turnId?: TurnId;
      state?: "pending" | "completed";
    } = {},
  ) =>
    system.run(system.sql`
        INSERT INTO projection_turns
          (thread_id, turn_id, pending_message_id, state, requested_at,
           checkpoint_files_json)
        VALUES (${input.threadId ?? threadId}, ${input.turnId ?? null},
          'unscoped-watch-pending-message', ${input.state ?? "pending"}, ${now()}, '[]')
      `);
  const readTurns = () =>
    system.run(system.sql<Record<string, unknown>>`
        SELECT * FROM projection_turns WHERE thread_id = ${threadId} ORDER BY row_id
      `);
  return { ...system, dispatch, threadId, session, command, seedTurn, readTurns };
}

describe("OrchestrationEngine unscoped-watch pending admission", () => {
  it("admits an exact watch when only foreign, bound, or terminal turn rows exist", async () => {
    const system = await createWatchFixture();
    try {
      await system.seedTurn({ threadId: ThreadId.make("unscoped-watch-peer") });
      await system.seedTurn({ turnId: TurnId.make("unscoped-watch-bound-turn") });
      await system.seedTurn({ state: "completed" });
      const before = await system.readModel();
      await system.dispatch(system.command);
      const after = await system.readModel();
      expect(after.threads[0]?.session?.status).toBe("error");
      const events = await system.run(
        system.engine.readEvents(before.snapshotSequence).pipe(Stream.runCollect),
      );
      expect(events).toHaveLength(1);
      expect(events[0]?.type).toBe("thread.session-set");
      expect(events[0]?.payload).not.toHaveProperty("requiresNoPendingTurnStart");
      const [row] = await system.run(system.sql<{ payload_json: string }>`
        SELECT payload_json FROM orchestration_events
        WHERE command_id = ${system.command.commandId}
      `);
      expect(row).toBeDefined();
      expect(JSON.parse(row!.payload_json)).not.toHaveProperty("requiresNoPendingTurnStart");
    } finally {
      await system.dispose();
    }
  });

  it("rejects pending work without events or row consumption and keeps rejected replay fenced", async () => {
    const system = await createWatchFixture();
    try {
      await system.seedTurn();
      const before = await system.readModel();
      const pendingBefore = await system.readTurns();
      const result = await system.run(
        system.engine
          .dispatch(system.command)
          .pipe(Effect.match({ onSuccess: () => null, onFailure: (error) => error })),
      );
      expect(result).toMatchObject({
        _tag: "OrchestrationCommandInvariantError",
        detail: SESSION_LIFECYCLE_SUPERSEDED,
      });
      expect(await system.readModel()).toEqual(before);
      expect(await system.readTurns()).toEqual(pendingBefore);
      expect(
        await system.run(system.engine.readEvents(before.snapshotSequence).pipe(Stream.runCollect)),
      ).toHaveLength(0);
      const receipts = await system.run(system.sql<{ status: string }>`
        SELECT status FROM orchestration_command_receipts
        WHERE command_id = ${system.command.commandId}
      `);
      expect(receipts).toEqual([{ status: "rejected" }]);
      // A removed provisional row is not permission to replay an old watch.
      // Its existing rejected receipt must retain benign supersession, with no
      // later session mutation even though the original condition disappeared.
      await system.run(system.sql`
        DELETE FROM projection_turns WHERE thread_id = ${system.threadId} AND turn_id IS NULL
      `);
      const replay = await system.run(
        system.engine
          .dispatch(system.command)
          .pipe(Effect.match({ onSuccess: () => null, onFailure: (error) => error })),
      );
      expect(replay?._tag).toBe("OrchestrationCommandPreviouslyRejectedError");
      expect(replay && isSupersededSessionLifecycle(replay)).toBe(true);
      expect(await system.readModel()).toEqual(before);
    } finally {
      await system.dispose();
    }
  });

  it("replays an accepted receipt without consuming subsequently pending work", async () => {
    const system = await createWatchFixture();
    try {
      const receipt = await system.dispatch(system.command);
      await system.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("server:unscoped-watch-current-ready"),
        threadId: system.threadId,
        session: system.session,
        createdAt: now(),
      });
      await system.seedTurn();
      const before = await system.readModel();
      const pendingBefore = await system.readTurns();
      expect(await system.dispatch(system.command)).toEqual(receipt);
      expect(await system.readModel()).toEqual(before);
      expect(await system.readTurns()).toEqual(pendingBefore);
      expect(
        await system.run(system.engine.readEvents(before.snapshotSequence).pipe(Stream.runCollect)),
      ).toHaveLength(0);
      const receipts = await system.run(system.sql<{ status: string }>`
        SELECT status FROM orchestration_command_receipts
        WHERE command_id = ${system.command.commandId}
      `);
      expect(receipts).toEqual([{ status: "accepted" }]);
    } finally {
      await system.dispose();
    }
  });
});

describe("OrchestrationEngine completed-root replacement admission", () => {
  it.each(["accepted", "interrupt", "newer-projection"] as const)(
    "atomically fences %s without timestamp ordering",
    async (variant) => {
      const system = await createOrchestrationSystem();
      const threadId = ThreadId.make("root-replacement-thread");
      const projectId = asProjectId("root-replacement-project");
      const expectedTurnId = asTurnId("completed-aggregate-root");
      const nextTurnId = asTurnId("new-native-root");
      const messageId = asMessageId("root-replacement-message");
      const providerInstanceId = ProviderInstanceId.make("codex");
      const modelSelection = { instanceId: providerInstanceId, model: "gpt-6-astra" };
      const dispatch = (command: OrchestrationCommand) =>
        system.run(system.engine.dispatch(command));
      try {
        await dispatch({
          type: "project.create",
          commandId: CommandId.make("replacement-project"),
          projectId,
          title: "Replacement",
          workspaceRoot: "/tmp/replacement",
          defaultModelSelection: modelSelection,
          createdAt: now(),
        });
        await dispatch({
          type: "thread.create",
          commandId: CommandId.make("replacement-thread"),
          threadId,
          projectId,
          title: "Replacement",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdAt: now(),
        });
        const session = {
          threadId,
          status: "running" as const,
          providerName: "codex" as const,
          providerInstanceId,
          runtimeMode: "full-access" as const,
          activeTurnId: expectedTurnId,
          lastError: null,
          updatedAt: now(),
        };
        await dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("server:replacement-old-root"),
          threadId,
          session,
          createdAt: now(),
        });
        const intent = await dispatch({
          type: "thread.turn.steer",
          commandId: CommandId.make("replacement-steer"),
          threadId,
          message: {
            messageId,
            role: "user",
            text: "Continue with this saved input.",
            attachments: [],
          },
          createdAt: now(),
        });
        // All commands deliberately share one timestamp. Admission must use
        // the serial command state and durable event sequence, not wall time.
        if (variant === "interrupt") {
          await dispatch({
            type: "thread.turn.interrupt",
            commandId: CommandId.make("replacement-stop"),
            threadId,
            turnId: expectedTurnId,
            createdAt: now(),
          });
        } else if (variant === "newer-projection") {
          await dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("server:replacement-newer-root"),
            threadId,
            session: { ...session, activeTurnId: asTurnId("newer-root") },
            createdAt: now(),
          });
        }
        const before = await system.readModel();
        const command: Extract<OrchestrationCommand, { type: "thread.session.set" }> = {
          type: "thread.session.set",
          commandId: CommandId.make("server:replacement-ack"),
          threadId,
          session: { ...session, activeTurnId: nextTurnId },
          createdAt: now(),
          codexRootReplacement: {
            expectedTurnId,
            providerInstanceId,
            messageId,
            intentSequence: intent.sequence,
          },
        };
        if (variant === "accepted") {
          const invalid = await system.run(
            Effect.exit(
              system.engine.dispatch({
                ...command,
                commandId: CommandId.make("server:replacement-invalid-intent"),
                codexRootReplacement: {
                  ...command.codexRootReplacement!,
                  intentSequence: intent.sequence - 1,
                },
              }),
            ),
          );
          expect(invalid._tag).toBe("Failure");
        }
        const result = await system.run(Effect.exit(system.engine.dispatch(command)));
        const after = await system.readModel();
        if (variant === "accepted") {
          expect(result._tag).toBe("Success");
          expect(after.threads[0]?.session?.activeTurnId).toBe(nextTurnId);
          const events = await system.run(
            system.engine.readEvents(intent.sequence).pipe(Stream.runCollect),
          );
          const committed = events.find((event) => event.commandId === command.commandId);
          expect(committed?.type).toBe("thread.session-set");
          expect(committed?.payload).not.toHaveProperty("codexRootReplacement");
        } else {
          expect(result._tag).toBe("Failure");
          expect(after.threads[0]?.session).toEqual(before.threads[0]?.session);
          expect(after.snapshotSequence).toBe(before.snapshotSequence);
        }
      } finally {
        await system.dispose();
      }
    },
  );
});

/** A fully durable stopped turn/loss marker, without any real provider I/O. */
async function createRuntimeRecoveryFixture() {
  const system = await createOrchestrationSystem();
  const threadId = ThreadId.make("runtime-recovery-thread");
  const turnId = TurnId.make("runtime-recovery-turn");
  const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-astra" };
  const dispatch = (command: OrchestrationCommand) => system.run(system.engine.dispatch(command));
  await dispatch({
    type: "project.create",
    commandId: CommandId.make("project-recovery-create"),
    projectId: asProjectId("runtime-recovery-project"),
    title: "Recovery",
    workspaceRoot: "/tmp/recovery",
    defaultModelSelection: modelSelection,
    createdAt: now(),
  });
  await dispatch({
    type: "thread.create",
    commandId: CommandId.make("thread-recovery-create"),
    threadId,
    projectId: asProjectId("runtime-recovery-project"),
    title: "Recovery",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdAt: now(),
  });
  await dispatch({
    type: "thread.turn.start",
    commandId: CommandId.make("original-user-start"),
    threadId,
    message: {
      messageId: asMessageId("original-user-message"),
      role: "user",
      text: "Work on this task.",
      attachments: [],
    },
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    createdAt: now(),
  });
  for (const status of ["running", "stopped"] as const) {
    await dispatch({
      type: "thread.session.set",
      commandId: CommandId.make(`server:recovery-${status}`),
      threadId,
      session: {
        threadId,
        status,
        providerName: "codex",
        providerInstanceId: modelSelection.instanceId,
        runtimeMode: "full-access",
        activeTurnId: status === "running" ? turnId : null,
        lastError: null,
        updatedAt: now(),
      },
      createdAt: now(),
    });
  }
  const marker = await dispatch({
    type: "thread.activity.append",
    commandId: CommandId.make("server:recovery-loss"),
    threadId,
    activity: {
      id: EventId.make("runtime-recovery-loss"),
      tone: "info",
      kind: "runtime.warning",
      summary: "Provider runtime ownership lost",
      turnId,
      createdAt: now(),
      payload: { recovery: "provider-runtime-ownership-lost", sessionUpdatedAt: now() },
    },
    createdAt: now(),
  });
  const runtimeRecovery = { sourceEventSequence: marker.sequence, turnId, sessionUpdatedAt: now() };
  const command: Extract<OrchestrationCommand, { type: "thread.turn.start" }> = {
    type: "thread.turn.start",
    commandId: CommandId.make("server:runtime-recovery-start"),
    threadId,
    message: {
      messageId: asMessageId("runtime-recovery-message"),
      role: "user",
      text: "Continue the interrupted work.",
      attachments: [],
    },
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    runtimeRecovery,
    createdAt: now(),
  };
  return { ...system, dispatch, command, threadId, turnId, runtimeRecovery };
}

async function createRewindFixture() {
  const system = await createRuntimeRecoveryFixture();
  const intent = await system.dispatch({
    type: "thread.checkpoint.revert",
    commandId: CommandId.make("rewind-request"),
    threadId: system.threadId,
    turnCount: 0,
    createdAt: now(),
  });
  const completion: Extract<OrchestrationCommand, { type: "thread.revert.complete" }> = {
    type: "thread.revert.complete",
    commandId: CommandId.make("server:rewind-complete"),
    threadId: system.threadId,
    turnCount: 0,
    expectedControlSequence: intent.sequence,
    createdAt: now(),
  };
  return { ...system, completion };
}

describe("OrchestrationEngine rewind completion transaction", () => {
  it("commits only the exact current control and safely replays its accepted receipt", async () => {
    const system = await createRewindFixture();
    try {
      // Presentation-only metadata is deliberately not a newer control.
      await system.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("server:rewind-title"),
        threadId: system.threadId,
        title: "Retitled while preparing",
      });
      expect((await system.readModel()).threads[0]?.messages).toHaveLength(1);
      const receipt = await system.dispatch(system.completion);
      expect((await system.readModel()).threads[0]?.messages).toHaveLength(0);
      expect(await system.dispatch(system.completion)).toEqual(receipt);
      const events = await system.run(system.sql<{ event_type: string }>`
        SELECT event_type FROM orchestration_events
        WHERE command_id = ${system.completion.commandId}`);
      expect(events).toEqual([{ event_type: "thread.reverted" }]);
    } finally {
      await system.dispose();
    }
  });

  it.each(["turn", "stop", "missing authority"] as const)(
    "refuses %s before truncating any projection or publishing an accepted completion",
    async (variant) => {
      const system = await createRewindFixture();
      try {
        if (variant === "stop") {
          await expect(
            system.dispatch({
              ...system.completion,
              commandId: CommandId.make("server:rewind-complete-wrong-seq"),
              expectedControlSequence: system.completion.expectedControlSequence! - 1,
            }),
          ).rejects.toMatchObject({
            _tag: "OrchestrationCommandInvariantError",
            commandType: "thread.revert.complete",
          });
        }
        const base = {
          commandId: CommandId.make("new-human-control"),
          threadId: system.threadId,
          createdAt: now(),
        };
        if (variant === "turn") {
          await system.dispatch({
            ...system.command,
            ...base,
            runtimeRecovery: undefined,
            message: {
              ...system.command.message,
              messageId: asMessageId("new-human-message"),
              text: "Do not discard this newer request.",
            },
          });
        } else if (variant === "stop") {
          await system.dispatch({ ...base, type: "thread.session.stop" });
        } else if (variant === "missing authority") {
          await system.run(system.sql`DELETE FROM orchestration_runtime_recovery_controls
            WHERE thread_id = ${system.threadId}`);
        }
        const before = await system.readModel();
        const completion = {
          ...system.completion,
          expectedControlSequence:
            variant === "missing authority" ? 0 : system.completion.expectedControlSequence,
        };
        await expect(system.dispatch(completion)).rejects.toMatchObject({
          _tag: "OrchestrationCommandInvariantError",
          commandType: "thread.revert.complete",
        });
        expect(await system.readModel()).toEqual(before);
        const events = await system.run(system.sql`
          SELECT sequence FROM orchestration_events WHERE command_id = ${completion.commandId}`);
        expect(events).toEqual([]);
        const receipts = await system.run(system.sql<{ status: string }>`
          SELECT status FROM orchestration_command_receipts WHERE command_id = ${completion.commandId}`);
        expect(receipts).toEqual([{ status: "rejected" }]);
        await expect(system.dispatch(completion)).rejects.toMatchObject({
          _tag: "OrchestrationCommandPreviouslyRejectedError",
        });
        expect(await system.readModel()).toEqual(before);
      } finally {
        await system.dispose();
      }
    },
  );

  it("fails closed when the SQL writer cannot be acquired before authority verification", async () => {
    const system = await createRewindFixture();
    try {
      const before = await system.readModel();
      // An injected local SQLite failure proves admission actually acquires
      // the writer; a read-only preflight would incorrectly complete here.
      await system.run(system.sql`CREATE TRIGGER fixture_rewind_writer_denied
        BEFORE UPDATE ON orchestration_runtime_recovery_control_state
        BEGIN SELECT RAISE(ABORT, 'fixture writer denied'); END`);
      await expect(system.dispatch(system.completion)).rejects.toMatchObject({
        _tag: "PersistenceSqlError",
      });
      expect(await system.readModel()).toEqual(before);
      expect(
        await system.run(system.sql`
        SELECT command_id FROM orchestration_command_receipts
        WHERE command_id = ${system.completion.commandId}`),
      ).toEqual([]);
    } finally {
      await system.dispose();
    }
  });

  it("preserves the legacy completion path when no native-rewind fence is supplied", async () => {
    const system = await createRewindFixture();
    try {
      await system.dispatch({
        type: "thread.session.stop",
        commandId: CommandId.make("legacy-stop"),
        threadId: system.threadId,
        createdAt: now(),
      });
      await system.dispatch({ ...system.completion, expectedControlSequence: undefined });
      expect((await system.readModel()).threads[0]?.messages).toHaveLength(0);
    } finally {
      await system.dispose();
    }
  });
});

describe("OrchestrationEngine runtime recovery barriers", () => {
  it("does not reuse a recorded native review as consent for automatic continuation", async () => {
    const system = await createRuntimeRecoveryFixture();
    try {
      const input = { ...system.runtimeRecovery, threadId: system.threadId };
      expect(await system.run(system.readRuntimeRecoveryBarrier(input))).toBe(true);
      await system.run(system.sql`
        UPDATE orchestration_events
        SET payload_json = json_set(payload_json, '$.codexReview', json_object('type', 'uncommittedChanges'))
        WHERE command_id = 'original-user-start' AND event_type = 'thread.turn-start-requested'
      `);
      const priorIntent = await system.run(
        system.engine.readEvents(0).pipe(
          Stream.filter((event) => event.type === "thread.turn-start-requested"),
          Stream.runHead,
        ),
      );
      expect(Option.getOrUndefined(priorIntent)).toMatchObject({
        payload: { codexReview: { type: "uncommittedChanges" } },
      });
      expect(await system.run(system.readRuntimeRecoveryBarrier(input))).toBe(false);
    } finally {
      await system.dispose();
    }
  });

  it("does not treat a scheduled start as fresh human recovery consent", async () => {
    const system = await createRuntimeRecoveryFixture();
    try {
      const scheduled = await system.run(
        seedScheduledFollowUp(system.sql, {
          threadId: system.threadId,
          modelSelection: system.command.modelSelection!,
          runtimeMode: "full-access",
          createdAt: now(),
        }),
      );
      await system.dispatch(scheduled);
      const markLoss = async (key: string) => {
        const marker = await system.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make(`server:${key}`),
          threadId: system.threadId,
          activity: {
            id: EventId.make(key),
            kind: "runtime.warning",
            tone: "info",
            summary: "Synthetic ownership loss",
            turnId: system.turnId,
            createdAt: now(),
            payload: { recovery: "provider-runtime-ownership-lost", sessionUpdatedAt: now() },
          },
          createdAt: now(),
        });
        return system.run(
          system.readRuntimeRecoveryBarrier({
            ...system.runtimeRecovery,
            threadId: system.threadId,
            sourceEventSequence: marker.sequence,
          }),
        );
      };
      expect(await markLoss("scheduled-loss")).toBe(false);
      await system.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("fresh-human-after-schedule"),
        threadId: system.threadId,
        message: {
          messageId: asMessageId("fresh-human-after-schedule"),
          role: "user",
          text: "Continue this work.",
          attachments: [],
        },
        modelSelection: system.command.modelSelection!,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdAt: now(),
      });
      // A historical scheduled row remains a valid control record, not corrupt
      // evidence that blocks later independently authorized human work forever.
      expect(await markLoss("human-loss-after-schedule")).toBe(true);
    } finally {
      await system.dispose();
    }
  });

  it("preserves continuation consent through title-only metadata before or after loss", async () => {
    const system = await createRuntimeRecoveryFixture();
    try {
      await system.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("server:automatic-title"),
        threadId: system.threadId,
        title: "Automatic task title",
      });
      expect(
        await system.run(
          system.readRuntimeRecoveryBarrier({
            ...system.runtimeRecovery,
            threadId: system.threadId,
          }),
        ),
      ).toBe(true);
      const newerMarker = await system.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make("server:loss-after-title"),
        threadId: system.threadId,
        createdAt: now(),
        activity: {
          id: EventId.make("loss-after-title"),
          kind: "runtime.warning",
          tone: "info",
          summary: "Ownership loss",
          turnId: system.turnId,
          createdAt: now(),
          payload: { recovery: "provider-runtime-ownership-lost", sessionUpdatedAt: now() },
        },
      });
      expect(
        await system.run(
          system.readRuntimeRecoveryBarrier({
            ...system.runtimeRecovery,
            sourceEventSequence: newerMarker.sequence,
            threadId: system.threadId,
          }),
        ),
      ).toBe(true);
    } finally {
      await system.dispose();
    }
  });

  it.each(["stop", "interrupt", "settings"] as const)(
    "does not let a delayed loss marker erase prior %s consent barriers",
    async (control) => {
      const system = await createRuntimeRecoveryFixture();
      try {
        const base = {
          commandId: CommandId.make("control-before-loss-marker"),
          threadId: system.threadId,
          createdAt: now(),
        };
        if (control === "stop") {
          await system.dispatch({ ...base, type: "thread.session.stop" });
        } else if (control === "interrupt") {
          await system.dispatch({ ...base, type: "thread.turn.interrupt", turnId: system.turnId });
        } else {
          await system.dispatch({ ...base, type: "thread.meta.update", branch: "changed-branch" });
        }
        const appendDelayedMarker = (suffix: string) =>
          system.dispatch({
            type: "thread.activity.append",
            commandId: CommandId.make(`server:delayed-loss-${suffix}`),
            threadId: system.threadId,
            createdAt: now(),
            activity: {
              id: EventId.make(`delayed-loss-${suffix}`),
              kind: "runtime.warning",
              tone: "info",
              summary: "Ownership loss",
              turnId: system.turnId,
              createdAt: now(),
              payload: { recovery: "provider-runtime-ownership-lost", sessionUpdatedAt: now() },
            },
          });
        const delayed = await appendDelayedMarker("blocked");
        const blockedGuard = { ...system.runtimeRecovery, sourceEventSequence: delayed.sequence };
        expect(
          await system.run(
            system.readRuntimeRecoveryBarrier({ ...blockedGuard, threadId: system.threadId }),
          ),
        ).toBe(false);
        expect(
          (
            await system.run(
              Effect.exit(
                system.engine.dispatch({ ...system.command, runtimeRecovery: blockedGuard }),
              ),
            )
          )._tag,
        ).toBe("Failure");

        // Only fresh explicit user work releases the prior control. A new loss
        // warning alone never resets Stop, even with identical timestamps.
        await system.dispatch({
          ...system.command,
          commandId: CommandId.make("new-explicit-user-start"),
          runtimeRecovery: undefined,
          message: {
            ...system.command.message,
            messageId: asMessageId("new-explicit-user-message"),
          },
        });
        const renewed = await appendDelayedMarker("renewed");
        expect(
          await system.run(
            system.readRuntimeRecoveryBarrier({
              ...system.runtimeRecovery,
              sourceEventSequence: renewed.sequence,
              threadId: system.threadId,
            }),
          ),
        ).toBe(true);
      } finally {
        await system.dispose();
      }
    },
  );

  it("requires fresh explicit input after the control ledger completeness fence", async () => {
    const system = await createRuntimeRecoveryFixture();
    try {
      // Simulate an old user turn whose loss becomes observable after upgrade.
      // Historical controls are unknown, so its old start is not consent.
      await system.run(system.sql`UPDATE orchestration_runtime_recovery_control_state
        SET indexed_from_sequence = ${system.runtimeRecovery.sourceEventSequence} WHERE singleton = 1`);
      expect(
        await system.run(
          system.readRuntimeRecoveryBarrier({
            ...system.runtimeRecovery,
            threadId: system.threadId,
          }),
        ),
      ).toBe(false);
    } finally {
      await system.dispose();
    }
  });

  it("authenticates one loss marker and exempts only its exact admitted recovery intent", async () => {
    const system = await createRuntimeRecoveryFixture();
    try {
      const input = { ...system.runtimeRecovery, threadId: system.threadId };
      expect(await system.run(system.readRuntimeRecoveryBarrier(input))).toBe(true);
      const accepted = await system.dispatch(system.command);
      const exactIntent = await system.run(
        Stream.runCollect(system.engine.readEvents(accepted.sequence - 1, 1)),
      );
      expect(Array.from(exactIntent).map((event) => event.sequence)).toEqual([accepted.sequence]);
      expect(await system.run(system.readRuntimeRecoveryBarrier(input))).toBe(false);
      expect(
        await system.run(
          system.readRuntimeRecoveryBarrier({
            ...input,
            recoveryIntentSequence: accepted.sequence,
          }),
        ),
      ).toBe(true);
      expect(
        await system.run(
          system.readRuntimeRecoveryBarrier({
            ...input,
            recoveryIntentSequence: accepted.sequence - 1,
          }),
        ),
      ).toBe(false);
      await system.dispatch({
        type: "thread.session.stop",
        commandId: CommandId.make("stop-after-recovery"),
        threadId: system.threadId,
        createdAt: now(),
      });
      expect(
        await system.run(
          system.readRuntimeRecoveryBarrier({
            ...input,
            recoveryIntentSequence: accepted.sequence,
          }),
        ),
      ).toBe(false);
    } finally {
      await system.dispose();
    }
  });

  it.each(["thread.session.stop", "thread.turn.start", "thread.meta.update"] as const)(
    "rejects recovery after a durable %s, before committing any send",
    async (type) => {
      const system = await createRuntimeRecoveryFixture();
      try {
        const base = {
          commandId: CommandId.make("newer-control"),
          threadId: system.threadId,
          createdAt: now(),
        };
        if (type === "thread.turn.start") {
          await system.dispatch({
            ...system.command,
            ...base,
            runtimeRecovery: undefined,
            message: { ...system.command.message, messageId: asMessageId("newer-user-message") },
          });
        } else if (type === "thread.meta.update") {
          await system.dispatch({
            ...base,
            type,
            modelSelection: {
              instanceId: ProviderInstanceId.make("other-codex"),
              model: "gpt-6-astra",
            },
          });
        } else {
          await system.dispatch({ ...base, type });
        }
        expect(
          await system.run(
            system.readRuntimeRecoveryBarrier({
              ...system.runtimeRecovery,
              threadId: system.threadId,
            }),
          ),
        ).toBe(false);
        const before = await system.readModel();
        const result = await system.run(Effect.exit(system.engine.dispatch(system.command)));
        expect(result._tag).toBe("Failure");
        const after = await system.readModel();
        expect(after.snapshotSequence).toBe(before.snapshotSequence);
        expect(
          after.threads[0]?.messages.some(
            (message) => message.id === system.command.message.messageId,
          ),
        ).toBe(false);
      } finally {
        await system.dispose();
      }
    },
  );

  it("fails closed for forged actor/marker/turn/session/sequence authority", async () => {
    const system = await createRuntimeRecoveryFixture();
    try {
      const input = { ...system.runtimeRecovery, threadId: system.threadId };
      for (const invalid of [
        { ...input, sourceEventSequence: 0 },
        { ...input, sourceEventSequence: input.sourceEventSequence - 1 },
        { ...input, threadId: ThreadId.make("wrong-thread") },
        { ...input, turnId: TurnId.make("wrong-turn") },
        { ...input, sessionUpdatedAt: "2026-01-01T00:00:01.000Z" },
      ]) {
        expect(await system.run(system.readRuntimeRecoveryBarrier(invalid))).toBe(false);
      }
      for (const actor of ["provider", "client"]) {
        await system.run(system.sql`UPDATE orchestration_events SET actor_kind = ${actor}
          WHERE sequence = ${input.sourceEventSequence}`);
        expect(await system.run(system.readRuntimeRecoveryBarrier(input))).toBe(false);
      }
      const before = await system.readModel();
      expect((await system.run(Effect.exit(system.engine.dispatch(system.command))))._tag).toBe(
        "Failure",
      );
      expect((await system.readModel()).snapshotSequence).toBe(before.snapshotSequence);
    } finally {
      await system.dispose();
    }
  });

  it("bounds old same-thread suffixes and ignores activity in unrelated threads", async () => {
    const system = await createRuntimeRecoveryFixture();
    try {
      const input = { ...system.runtimeRecovery, threadId: system.threadId };
      // Insert harmless event records directly to exercise the bounded ledger
      // reader without projecting hundreds of artificial transcript entries.
      const appendNoise = (streamId: string, count: number) =>
        system.run(system.sql`
        WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM numbers WHERE n < ${count})
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json
        ) SELECT ${streamId} || '-' || n, 'thread', ${streamId}, 100 + n,
          'thread.message-sent', ${now()}, NULL, NULL, NULL, 'provider', '{}', '{}' FROM numbers
      `);
      await appendNoise("unrelated-thread", 300);
      expect(await system.run(system.readRuntimeRecoveryBarrier(input))).toBe(true);
      await appendNoise(system.threadId, 257);
      expect(await system.run(system.readRuntimeRecoveryBarrier(input))).toBe(false);
    } finally {
      await system.dispose();
    }
  });
});

describe("OrchestrationEngine", () => {
  it("bootstraps command handling from persisted projections without reading the full snapshot", async () => {
    let nextSequence = 8;
    const eventStore: OrchestrationEventStoreShape = {
      append: (event) =>
        Effect.sync(() => {
          const savedEvent = {
            ...event,
            sequence: nextSequence,
          } as OrchestrationEvent;
          nextSequence += 1;
          return savedEvent;
        }),
      readFromSequence: () => Stream.empty,
      readAll: () =>
        Stream.fail(
          new PersistenceSqlError({
            operation: "test.readAll",
            detail: "historical replay should not be used during bootstrap",
          }),
        ),
    };

    const projectionSnapshot = {
      snapshotSequence: 7,
      updatedAt: "2026-03-03T00:00:04.000Z",
      projects: [
        {
          id: asProjectId("project-bootstrap"),
          title: "Bootstrap Project",
          workspaceRoot: "/tmp/project-bootstrap",
          defaultModelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          scripts: [],
          createdAt: "2026-03-03T00:00:00.000Z",
          updatedAt: "2026-03-03T00:00:01.000Z",
          deletedAt: null,
        },
      ],
      threads: [
        {
          id: ThreadId.make("thread-bootstrap"),
          projectId: asProjectId("project-bootstrap"),
          title: "Bootstrap Thread",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "full-access" as const,
          branch: null,
          worktreePath: null,
          latestTurn: null,
          createdAt: "2026-03-03T00:00:02.000Z",
          updatedAt: "2026-03-03T00:00:03.000Z",
          archivedAt: null,
          deletedAt: null,
          messages: [],
          proposedPlans: [],
          activities: [],
          checkpoints: [],
          session: null,
        },
      ],
    };
    const commandReadModel = {
      ...projectionSnapshot,
      threads: projectionSnapshot.threads.map((thread) => ({
        ...thread,
        messages: [],
        proposedPlans: [],
        activities: [],
        checkpoints: [],
      })),
    };
    let fullSnapshotReadCount = 0;

    const layer = OrchestrationEngineLive.pipe(
      Layer.provide(
        Layer.succeed(ProjectionSnapshotQuery, {
          hasActiveDesktopWork: () => Effect.succeed(false),
          getCommandReadModel: () => Effect.succeed(commandReadModel),
          getSnapshot: () =>
            Effect.sync(() => {
              fullSnapshotReadCount += 1;
              return projectionSnapshot;
            }),
          getShellSnapshot: () =>
            Effect.succeed({
              snapshotSequence: projectionSnapshot.snapshotSequence,
              projects: [],
              threads: [],
              updatedAt: projectionSnapshot.updatedAt,
            }),
          getArchivedShellSnapshot: () =>
            Effect.succeed({
              snapshotSequence: projectionSnapshot.snapshotSequence,
              projects: [],
              threads: [],
              updatedAt: projectionSnapshot.updatedAt,
            }),
          getDeletedShellSnapshot: () =>
            Effect.succeed({
              snapshotSequence: projectionSnapshot.snapshotSequence,
              projects: [],
              threads: [],
              updatedAt: projectionSnapshot.updatedAt,
            }),
          getThreadForkSourceVersion: () => Effect.succeed(0),
          hasPendingContextBootstrap: () => Effect.succeed(false),
          getThreadForkMessageCount: () => Effect.succeed(0),
          getSnapshotSequence: () =>
            Effect.succeed({ snapshotSequence: projectionSnapshot.snapshotSequence }),
          getCounts: () => Effect.succeed({ projectCount: 1, threadCount: 1 }),
          getActiveProjectByWorkspaceRoot: () => Effect.succeed(Option.none()),
          getProjectShellById: () => Effect.succeed(Option.none()),
          getFirstActiveThreadIdByProjectId: () => Effect.succeed(Option.none()),
          getThreadCheckpointContext: () => Effect.succeed(Option.none()),
          getThreadShellById: () => Effect.succeed(Option.none()),
          getPostTerminalStaleSteerCandidates: () => Effect.succeed([]),
          getCodexSteerAcceptanceEvidence: () => Effect.succeed([]),
          getUnsettledCodexSteerIntentEvents: () => Effect.succeed([]),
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
          getThreadDetailById: () => Effect.succeed(Option.none()),
          getThreadDetailSnapshotById: () => Effect.succeed(Option.none()),
        }),
      ),
      Layer.provide(
        Layer.succeed(OrchestrationProjectionPipeline, {
          bootstrap: Effect.void,
          projectEvent: () => Effect.void,
        } satisfies OrchestrationProjectionPipelineShape),
      ),
      Layer.provide(Layer.succeed(OrchestrationEventStore, eventStore)),
      Layer.provide(OrchestrationCommandReceiptRepositoryLive),
      Layer.provide(SqlitePersistenceTest),
    );

    const runtime = ManagedRuntime.make(layer);

    const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
    const result = await runtime.runPromise(
      engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-bootstrap-thread-update"),
        threadId: ThreadId.make("thread-bootstrap"),
        title: "Updated Bootstrap Thread",
      }),
    );

    expect(result.sequence).toBe(8);
    expect(fullSnapshotReadCount).toBe(0);

    await runtime.dispose();
  });

  it("durably routes repeated turn starts while the provider turn is unsettled", async () => {
    const createdAt = now();
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const queuedAttachments = [
      {
        type: "image" as const,
        id: "attachment-follow-up-1",
        name: "follow-up.png",
        mimeType: "image/png",
        sizeBytes: 128,
      },
    ] as unknown as ChatAttachment[];

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-single-flight-create"),
        projectId: asProjectId("project-single-flight"),
        title: "Project Single Flight",
        workspaceRoot: "/tmp/project-single-flight",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-single-flight-create"),
        threadId: ThreadId.make("thread-single-flight"),
        projectId: asProjectId("project-single-flight"),
        title: "Thread",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-single-flight-1"),
        threadId: ThreadId.make("thread-single-flight"),
        message: {
          messageId: asMessageId("msg-single-flight-1"),
          role: "user",
          text: "first",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt,
      }),
    );

    const snapshotAfterFirstStart = await system.readModel();
    const threadAfterFirstStart = snapshotAfterFirstStart.threads.find(
      (thread) => thread.id === "thread-single-flight",
    );
    expect(threadAfterFirstStart?.session?.status).toBe("starting");

    const materializingFollowUp = {
      type: "thread.turn.start",
      commandId: CommandId.make("cmd-turn-start-single-flight-2"),
      threadId: ThreadId.make("thread-single-flight"),
      message: {
        messageId: asMessageId("msg-single-flight-2"),
        role: "user",
        text: "second",
        attachments: queuedAttachments,
      },
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      runtimeMode: "full-access",
      createdAt: "2026-01-01T00:00:01.000Z",
    } satisfies OrchestrationCommand;

    await system.run(engine.dispatch(materializingFollowUp));
    // A reconnect can retry the exact command after its response is lost. The
    // durable command receipt must return the prior result without duplicating
    // either the user message or provider intent.
    await system.run(engine.dispatch(materializingFollowUp));

    await system.run(
      engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-running-without-active-turn"),
        threadId: ThreadId.make("thread-single-flight"),
        session: {
          threadId: ThreadId.make("thread-single-flight"),
          status: "running",
          providerName: "claudeAgent",
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: "2026-01-01T00:00:02.000Z",
        },
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );

    await system.run(
      engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-running-without-active-turn"),
        threadId: ThreadId.make("thread-single-flight"),
        message: {
          messageId: asMessageId("msg-running-without-active-turn"),
          role: "user",
          text: "third",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: "2026-01-01T00:00:03.000Z",
      }),
    );

    const events = await system.run(
      Stream.runCollect(engine.readEvents(0)).pipe(
        Effect.map((chunk): OrchestrationEvent[] => Array.from(chunk)),
      ),
    );
    expect(events.filter((event) => event.type === "thread.turn-start-requested")).toHaveLength(1);
    expect(events.filter((event) => event.type === "thread.turn-steer-requested")).toHaveLength(2);
    expect(
      events
        .filter(
          (event): event is Extract<OrchestrationEvent, { type: "thread.turn-steer-requested" }> =>
            event.type === "thread.turn-steer-requested",
        )
        .map((event) => event.payload.expectedTurnId),
    ).toEqual([null, null]);
    expect(events.filter((event) => event.type === "thread.message-sent")).toHaveLength(3);
    expect(
      events.find(
        (event): event is Extract<OrchestrationEvent, { type: "thread.message-sent" }> =>
          event.type === "thread.message-sent" && event.payload.messageId === "msg-single-flight-2",
      )?.payload,
    ).toMatchObject({
      turnId: null,
      attachments: queuedAttachments,
    });
    expect(
      events.find(
        (event): event is Extract<OrchestrationEvent, { type: "thread.message-sent" }> =>
          event.type === "thread.message-sent" &&
          event.payload.messageId === "msg-running-without-active-turn",
      )?.payload.turnId,
    ).toBeNull();

    await system.dispose();
  });

  it.each([
    { attachmentType: "image", nonSteerableTurnKind: "compact", reuseHandle: false },
    { attachmentType: "file", nonSteerableTurnKind: "review", reuseHandle: true },
  ] as const)(
    "binds client MessageIds once while permitting one server-authorized exact steer retry ($attachmentType/$nonSteerableTurnKind)",
    async ({ attachmentType, nonSteerableTurnKind, reuseHandle }) => {
      const createdAt = now();
      const system = await createOrchestrationSystem();
      const { engine } = system;
      const threadId = ThreadId.make("thread-message-identity");
      const messageId = asMessageId("message-stable-retry");
      const originalAttachment = {
        type: attachmentType,
        id: "attachment-original",
        name: attachmentType === "image" ? "evidence.png" : "evidence.tex",
        mimeType: attachmentType === "image" ? "image/png" : "application/x-tex",
        sizeBytes: 512,
      } as unknown as ChatAttachment;
      const reuploadedAttachment = {
        ...originalAttachment,
        id: "attachment-reuploaded",
        mimeType: originalAttachment.mimeType.toUpperCase(),
      } as unknown as ChatAttachment;
      const changedBytesAttachment = {
        ...originalAttachment,
        id: "attachment-changed-bytes",
      } as unknown as ChatAttachment;
      const retryAttachment = reuseHandle ? originalAttachment : reuploadedAttachment;

      await system.run(
        engine.dispatch({
          type: "project.create",
          commandId: CommandId.make("cmd-project-message-identity"),
          projectId: asProjectId("project-message-identity"),
          title: "Message identity",
          workspaceRoot: "/tmp/project-message-identity",
          defaultModelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          createdAt,
        }),
      );
      await system.run(
        engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-thread-message-identity"),
          threadId,
          projectId: asProjectId("project-message-identity"),
          title: "Message identity",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "full-access",
          branch: null,
          worktreePath: null,
          createdAt,
        }),
      );
      const originalBytes = Buffer.alloc(originalAttachment.sizeBytes, 0x61);
      const changedBytes = Buffer.alloc(originalAttachment.sizeBytes, 0x62);
      await system.run(
        Effect.forEach(
          [originalAttachment, reuploadedAttachment],
          (attachment) =>
            insertAttachmentContentCommitment({
              sql: system.sql,
              attachmentId: attachment.id,
              threadId,
              contentSha256: computeAttachmentContentSha256(originalBytes),
              sizeBytes: attachment.sizeBytes,
            }),
          { concurrency: 1, discard: true },
        ),
      );
      await system.run(
        insertAttachmentContentCommitment({
          sql: system.sql,
          attachmentId: changedBytesAttachment.id,
          threadId,
          contentSha256: computeAttachmentContentSha256(changedBytes),
          sizeBytes: changedBytesAttachment.sizeBytes,
        }),
      );

      const originalCommand = {
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-message-identity-original"),
        threadId,
        message: {
          messageId,
          role: "user",
          text: "retry this exact input",
          attachments: [originalAttachment],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access" as const,
        createdAt: "2026-01-01T00:00:01.000Z",
      } satisfies OrchestrationCommand;
      const first = await system.run(engine.dispatch(originalCommand));
      const exactReceiptReplay = await system.run(engine.dispatch(originalCommand));
      expect(exactReceiptReplay).toEqual(first);

      const unmarkedReuse = await system.run(
        Effect.exit(
          engine.dispatch({
            ...originalCommand,
            commandId: CommandId.make("cmd-message-identity-unmarked-reuse"),
          }),
        ),
      );
      expect(unmarkedReuse._tag).toBe("Failure");

      const changedContentReuse = await system.run(
        Effect.exit(
          engine.dispatch({
            ...originalCommand,
            commandId: CommandId.make("cmd-message-identity-changed-content"),
            message: {
              ...originalCommand.message,
              text: "replace the original input",
            },
          }),
        ),
      );
      expect(changedContentReuse._tag).toBe("Failure");

      await system.run(
        engine.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make("server:message-identity-retryable"),
          threadId,
          activity: {
            id: EventId.make("activity-message-identity-retryable"),
            tone: "info",
            kind: "provider.turn.steer.failed",
            summary: "Provider steer queued",
            payload: {
              provider: "codex",
              messageId,
              retryableFollowUp: true,
              codexNonSteerableTurnKind: nonSteerableTurnKind,
            },
            turnId: null,
            createdAt: "2026-01-01T00:00:02.000Z",
          },
          createdAt: "2026-01-01T00:00:02.000Z",
        }),
      );

      // A retryable provider failure does not authorize changing the canonical
      // message, even when the exact committed handle and bytes are reused.
      for (const [change, changedMessage] of [
        ["text", { ...originalCommand.message, text: "replace the original input" }],
        [
          "type",
          {
            ...originalCommand.message,
            attachments: [
              {
                ...originalAttachment,
                type: attachmentType === "image" ? "file" : "image",
              } as ChatAttachment,
            ],
          },
        ],
        [
          "name",
          {
            ...originalCommand.message,
            attachments: [{ ...originalAttachment, name: "different-name.tex" }],
          },
        ],
        [
          "mime",
          {
            ...originalCommand.message,
            attachments: [{ ...originalAttachment, mimeType: "application/octet-stream" }],
          },
        ],
        [
          "size",
          {
            ...originalCommand.message,
            attachments: [{ ...originalAttachment, sizeBytes: originalAttachment.sizeBytes + 1 }],
          },
        ],
        [
          "missing-commitment",
          {
            ...originalCommand.message,
            attachments: [{ ...originalAttachment, id: "attachment-without-commitment" }],
          },
        ],
      ] as const) {
        const changedIdentity = await system.run(
          Effect.exit(
            engine.dispatch({
              ...originalCommand,
              commandId: CommandId.make(`cmd-message-identity-changed-${change}-after-failure`),
              message: changedMessage,
            }),
          ),
        );
        expect(changedIdentity._tag, change).toBe("Failure");
      }

      // Equal metadata cannot authorize different bytes for either attachment
      // variant. Generic files retain their handle; reuploads still require the
      // same private commitment, not merely a matching filename and byte count.
      const changedBytesReuse = await system.run(
        Effect.exit(
          engine.dispatch({
            ...originalCommand,
            commandId: CommandId.make("cmd-message-identity-changed-bytes"),
            message: {
              ...originalCommand.message,
              attachments: [changedBytesAttachment],
            },
            createdAt: "2026-01-01T00:00:02.500Z",
          }),
        ),
      );
      expect(changedBytesReuse._tag).toBe("Failure");

      const authorizedRetry = await system.run(
        engine.dispatch({
          ...originalCommand,
          type: "thread.turn.steer",
          commandId: CommandId.make("cmd-message-identity-authorized-retry"),
          message: {
            ...originalCommand.message,
            attachments: [retryAttachment],
          },
          createdAt: "2026-01-01T00:00:03.000Z",
        }),
      );
      expect(authorizedRetry.sequence).toBeGreaterThan(first.sequence);

      // The retry's new message event consumes the older failure marker, so a
      // third command cannot replay the same identity before another failure.
      const consumedMarkerReuse = await system.run(
        Effect.exit(
          engine.dispatch({
            ...originalCommand,
            commandId: CommandId.make("cmd-message-identity-consumed-marker"),
            message: {
              ...originalCommand.message,
              attachments: [retryAttachment],
            },
            createdAt: "2026-01-01T00:00:04.000Z",
          }),
        ),
      );
      expect(consumedMarkerReuse._tag).toBe("Failure");

      await system.run(
        engine.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make("server:message-identity-second-retryable"),
          threadId,
          activity: {
            id: EventId.make("activity-message-identity-second-retryable"),
            tone: "info",
            kind: "provider.turn.steer.failed",
            summary: "Provider steer queued",
            payload: {
              provider: "codex",
              messageId,
              retryableFollowUp: true,
            },
            turnId: null,
            createdAt: "2026-01-01T00:00:05.000Z",
          },
          createdAt: "2026-01-01T00:00:05.000Z",
        }),
      );
      await system.run(
        engine.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make("server:message-identity-delivered"),
          threadId,
          activity: {
            id: EventId.make("activity-message-identity-delivered"),
            tone: "info",
            kind: "provider.turn.steer.delivered",
            summary: "Provider steer delivered",
            payload: {
              provider: "codex",
              messageId,
              delivery: "next-turn",
            },
            turnId: null,
            createdAt: "2026-01-01T00:00:06.000Z",
          },
          createdAt: "2026-01-01T00:00:06.000Z",
        }),
      );
      const deliveredReuse = await system.run(
        Effect.exit(
          engine.dispatch({
            ...originalCommand,
            commandId: CommandId.make("cmd-message-identity-after-delivery"),
            message: {
              ...originalCommand.message,
              attachments: [reuploadedAttachment],
            },
            createdAt: "2026-01-01T00:00:07.000Z",
          }),
        ),
      );
      expect(deliveredReuse._tag).toBe("Failure");

      // Internal terminal recovery is the only unconditional reuse path. The
      // client schema cannot author terminalRecovery, and the server command is
      // still protected by its deterministic receipt identity.
      const terminalRecovery = await system.run(
        engine.dispatch({
          type: "thread.turn.steer",
          commandId: CommandId.make("server:message-identity-terminal-recovery"),
          threadId,
          message: {
            ...originalCommand.message,
            attachments: [reuploadedAttachment],
          },
          terminalRecovery: {
            staleTurnId: asTurnId("turn-message-identity-stale"),
            intentSequence: 1,
          },
          createdAt: "2026-01-01T00:00:08.000Z",
        }),
      );
      expect(terminalRecovery.sequence).toBeGreaterThan(authorizedRetry.sequence);

      await system.dispose();
    },
  );

  it("keeps attachment byte commitments across restart and fails legacy identities closed", async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "cafe-message-commitment-restart-"));
    const dbPath = path.join(baseDir, "orchestration.sqlite");
    const threadId = ThreadId.make("thread-message-commitment-restart");
    const projectId = asProjectId("project-message-commitment-restart");
    const attachmentBytes = Buffer.from("same immutable attachment bytes", "utf8");
    const makeAttachment = (id: string): ChatAttachment =>
      ({
        type: "image",
        id,
        name: "restart.png",
        mimeType: "image/png",
        sizeBytes: attachmentBytes.byteLength,
      }) as ChatAttachment;
    const originalAttachment = makeAttachment("restart-attachment-original");
    const reuploadedAttachment = makeAttachment("restart-attachment-reuploaded");
    const legacyOriginalAttachment = makeAttachment("restart-attachment-legacy-original");
    const legacyReuploadedAttachment = makeAttachment("restart-attachment-legacy-reuploaded");
    let firstSystem: Awaited<ReturnType<typeof createPersistentOrchestrationSystem>> | undefined;
    let secondSystem: Awaited<ReturnType<typeof createPersistentOrchestrationSystem>> | undefined;

    try {
      firstSystem = await createPersistentOrchestrationSystem(dbPath, baseDir);
      await firstSystem.run(
        firstSystem.engine.dispatch({
          type: "project.create",
          commandId: CommandId.make("cmd-project-message-commitment-restart"),
          projectId,
          title: "Message commitment restart",
          workspaceRoot: "/tmp/project-message-commitment-restart",
          defaultModelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          createdAt: now(),
        }),
      );
      await firstSystem.run(
        firstSystem.engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-thread-message-commitment-restart"),
          threadId,
          projectId,
          title: "Message commitment restart",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "full-access",
          branch: null,
          worktreePath: null,
          createdAt: now(),
        }),
      );
      await firstSystem.run(
        insertAttachmentContentCommitment({
          sql: firstSystem.sql,
          attachmentId: originalAttachment.id,
          threadId,
          contentSha256: computeAttachmentContentSha256(attachmentBytes),
          sizeBytes: attachmentBytes.byteLength,
        }),
      );

      await firstSystem.run(
        firstSystem.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-message-commitment-restart-original"),
          threadId,
          message: {
            messageId: asMessageId("message-commitment-restart"),
            role: "user",
            text: "retry after restart",
            attachments: [originalAttachment],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "full-access",
          createdAt: "2026-01-01T00:01:00.000Z",
        }),
      );
      await firstSystem.run(
        firstSystem.engine.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make("server:message-commitment-restart-retryable"),
          threadId,
          activity: {
            id: EventId.make("activity-message-commitment-restart-retryable"),
            tone: "info",
            kind: "provider.turn.steer.failed",
            summary: "Provider steer queued",
            payload: {
              provider: "codex",
              messageId: asMessageId("message-commitment-restart"),
              retryableFollowUp: true,
            },
            turnId: null,
            createdAt: "2026-01-01T00:01:01.000Z",
          },
          createdAt: "2026-01-01T00:01:01.000Z",
        }),
      );

      // Simulate an attachment written by an older Cafe build. Its metadata is
      // durable, but no immutable content commitment exists to authorize reuse.
      await firstSystem.run(
        firstSystem.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-message-commitment-legacy-original"),
          threadId,
          message: {
            messageId: asMessageId("message-commitment-legacy"),
            role: "user",
            text: "legacy attachment retry",
            attachments: [legacyOriginalAttachment],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "full-access",
          createdAt: "2026-01-01T00:01:02.000Z",
        }),
      );
      await firstSystem.run(
        firstSystem.engine.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make("server:message-commitment-legacy-retryable"),
          threadId,
          activity: {
            id: EventId.make("activity-message-commitment-legacy-retryable"),
            tone: "info",
            kind: "provider.turn.steer.failed",
            summary: "Provider steer queued",
            payload: {
              provider: "codex",
              messageId: asMessageId("message-commitment-legacy"),
              retryableFollowUp: true,
            },
            turnId: null,
            createdAt: "2026-01-01T00:01:03.000Z",
          },
          createdAt: "2026-01-01T00:01:03.000Z",
        }),
      );
      await firstSystem.dispose();
      firstSystem = undefined;

      const restartedSystem = await createPersistentOrchestrationSystem(dbPath, baseDir);
      secondSystem = restartedSystem;
      await restartedSystem.run(
        Effect.forEach(
          [reuploadedAttachment, legacyReuploadedAttachment],
          (attachment) =>
            insertAttachmentContentCommitment({
              sql: restartedSystem.sql,
              attachmentId: attachment.id,
              threadId,
              contentSha256: computeAttachmentContentSha256(attachmentBytes),
              sizeBytes: attachmentBytes.byteLength,
            }),
          { concurrency: 1, discard: true },
        ),
      );

      const recovered = await restartedSystem.run(
        restartedSystem.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-message-commitment-restart-retry"),
          threadId,
          message: {
            messageId: asMessageId("message-commitment-restart"),
            role: "user",
            text: "retry after restart",
            attachments: [reuploadedAttachment],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "full-access",
          createdAt: "2026-01-01T00:01:04.000Z",
        }),
      );
      expect(recovered.sequence).toBeGreaterThan(0);

      const legacyRetry = await restartedSystem.run(
        Effect.exit(
          restartedSystem.engine.dispatch({
            type: "thread.turn.start",
            commandId: CommandId.make("cmd-message-commitment-legacy-retry"),
            threadId,
            message: {
              messageId: asMessageId("message-commitment-legacy"),
              role: "user",
              text: "legacy attachment retry",
              attachments: [legacyReuploadedAttachment],
            },
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            runtimeMode: "full-access",
            createdAt: "2026-01-01T00:01:05.000Z",
          }),
        ),
      );
      expect(legacyRetry._tag).toBe("Failure");
    } finally {
      await firstSystem?.dispose();
      await secondSystem?.dispose();
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  });

  it("routes a same-provider active turn into a steer but preserves a provider switch", async () => {
    const createdAt = now();
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const threadId = ThreadId.make("thread-start-routes-to-steer");
    const activeTurnId = TurnId.make("turn-active");

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-start-routes-to-steer-create"),
        projectId: asProjectId("project-start-routes-to-steer"),
        title: "Project Start Routes To Steer",
        workspaceRoot: "/tmp/project-start-routes-to-steer",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-4-8",
        },
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-start-routes-to-steer-create"),
        threadId,
        projectId: asProjectId("project-start-routes-to-steer"),
        title: "Thread",
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-4-8",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-start-routes-to-steer"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "claudeAgent",
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          runtimeMode: "full-access",
          activeTurnId,
          lastError: null,
          updatedAt: createdAt,
        },
        createdAt,
      }),
    );

    await system.run(
      engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-routes-to-steer"),
        threadId,
        message: {
          messageId: asMessageId("msg-start-routes-to-steer"),
          role: "user",
          text: "queued while Claude is active",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );

    const events = await system.run(
      Stream.runCollect(engine.readEvents(0)).pipe(
        Effect.map((chunk): OrchestrationEvent[] => Array.from(chunk)),
      ),
    );
    expect(events.filter((event) => event.type === "thread.turn-steer-requested")).toHaveLength(1);
    expect(
      events.find(
        (event): event is Extract<OrchestrationEvent, { type: "thread.turn-steer-requested" }> =>
          event.type === "thread.turn-steer-requested",
      )?.payload.expectedTurnId,
    ).toBe(activeTurnId);
    const routedMessage = events.find(
      (event): event is Extract<OrchestrationEvent, { type: "thread.message-sent" }> =>
        event.type === "thread.message-sent" &&
        event.payload.messageId === "msg-start-routes-to-steer",
    );
    expect(routedMessage?.payload.turnId).toBe(activeTurnId);
    expect(
      events.filter(
        (event): event is Extract<OrchestrationEvent, { type: "thread.turn-start-requested" }> =>
          event.type === "thread.turn-start-requested" &&
          event.payload.messageId === "msg-start-routes-to-steer",
      ),
    ).toHaveLength(0);

    await system.run(
      engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-routes-to-provider-switch"),
        threadId,
        message: {
          messageId: asMessageId("msg-start-routes-to-provider-switch"),
          role: "user",
          text: "switch from Claude to Codex",
          attachments: [],
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.6-sol",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );

    const eventsAfterSwitch = await system.run(
      Stream.runCollect(engine.readEvents(0)).pipe(
        Effect.map((chunk): OrchestrationEvent[] => Array.from(chunk)),
      ),
    );
    expect(
      eventsAfterSwitch.filter((event) => event.type === "thread.turn-steer-requested"),
    ).toHaveLength(1);
    expect(
      eventsAfterSwitch.find(
        (event): event is Extract<OrchestrationEvent, { type: "thread.turn-start-requested" }> =>
          event.type === "thread.turn-start-requested" &&
          event.payload.messageId === "msg-start-routes-to-provider-switch",
      )?.payload,
    ).toMatchObject({
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.6-sol",
      },
    });
    expect(
      eventsAfterSwitch.find(
        (event): event is Extract<OrchestrationEvent, { type: "thread.message-sent" }> =>
          event.type === "thread.message-sent" &&
          event.payload.messageId === "msg-start-routes-to-provider-switch",
      )?.payload.turnId,
    ).toBeNull();

    await system.dispose();
  });

  it("starts a new turn when only a stale latest running turn remains", async () => {
    const createdAt = now();
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const threadId = ThreadId.make("thread-stale-latest-running-starts-new-turn");

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-stale-latest-create"),
        projectId: asProjectId("project-stale-latest"),
        title: "Project Stale Latest",
        workspaceRoot: "/tmp/project-stale-latest",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.5",
        },
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-stale-latest-create"),
        threadId,
        projectId: asProjectId("project-stale-latest"),
        title: "Thread",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.5",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-stale-latest-first"),
        threadId,
        message: {
          messageId: asMessageId("msg-stale-latest-first"),
          role: "user",
          text: "first",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-stale-latest-ready"),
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

    await system.run(
      engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-stale-latest-second"),
        threadId,
        message: {
          messageId: asMessageId("msg-stale-latest-second"),
          role: "user",
          text: "second",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: "2026-01-01T00:00:03.000Z",
      }),
    );

    const events = await system.run(
      Stream.runCollect(engine.readEvents(0)).pipe(
        Effect.map((chunk): OrchestrationEvent[] => Array.from(chunk)),
      ),
    );
    expect(
      events.filter(
        (event): event is Extract<OrchestrationEvent, { type: "thread.turn-start-requested" }> =>
          event.type === "thread.turn-start-requested",
      ),
    ).toHaveLength(2);
    expect(
      events.filter(
        (event): event is Extract<OrchestrationEvent, { type: "thread.turn-steer-requested" }> =>
          event.type === "thread.turn-steer-requested",
      ),
    ).toHaveLength(0);
    const secondMessage = events.find(
      (event): event is Extract<OrchestrationEvent, { type: "thread.message-sent" }> =>
        event.type === "thread.message-sent" &&
        event.payload.messageId === "msg-stale-latest-second",
    );
    expect(secondMessage?.payload.turnId).toBeNull();

    await system.dispose();
  });

  it("archives and unarchives threads through orchestration commands", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = now();

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-archive-create"),
        projectId: asProjectId("project-archive"),
        title: "Project Archive",
        workspaceRoot: "/tmp/project-archive",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-archive-create"),
        threadId: ThreadId.make("thread-archive"),
        projectId: asProjectId("project-archive"),
        title: "Archive me",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );

    await system.run(
      engine.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("cmd-thread-archive"),
        threadId: ThreadId.make("thread-archive"),
      }),
    );
    expect(
      (await system.readModel()).threads.find((thread) => thread.id === "thread-archive")
        ?.archivedAt,
    ).not.toBeNull();

    await system.run(
      engine.dispatch({
        type: "thread.unarchive",
        commandId: CommandId.make("cmd-thread-unarchive"),
        threadId: ThreadId.make("thread-archive"),
      }),
    );
    expect(
      (await system.readModel()).threads.find((thread) => thread.id === "thread-archive")
        ?.archivedAt,
    ).toBeNull();

    await system.dispose();
  });

  it("replays append-only events from sequence", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = now();

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-replay-create"),
        projectId: asProjectId("project-replay"),
        title: "Replay Project",
        workspaceRoot: "/tmp/project-replay",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-replay-create"),
        threadId: ThreadId.make("thread-replay"),
        projectId: asProjectId("project-replay"),
        title: "replay",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("cmd-thread-replay-delete"),
        threadId: ThreadId.make("thread-replay"),
      }),
    );

    const events = await system.run(
      Stream.runCollect(engine.readEvents(0)).pipe(
        Effect.map((chunk): OrchestrationEvent[] => Array.from(chunk)),
      ),
    );
    expect(events.map((event) => event.type)).toEqual([
      "project.created",
      "thread.created",
      "thread.deleted",
    ]);
    await system.dispose();
  });

  it("commits selected Claude message forks from persisted history after restart", async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "cafe-message-fork-restart-"));
    const dbPath = path.join(baseDir, "orchestration.sqlite");
    const sourceId = ThreadId.make("message-fork-restart-source");
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const turnId = TurnId.make("message-fork-restart-turn");
    const messages = [MessageId.make("assistant:intermediate"), MessageId.make("assistant:final")];
    let system: Awaited<ReturnType<typeof createPersistentOrchestrationSystem>> | undefined;
    try {
      system = await createPersistentOrchestrationSystem(dbPath, baseDir);
      await system.run(
        system.engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("message-fork-restart-create"),
          threadId: sourceId,
          projectId: null,
          title: "Source",
          modelSelection: { instanceId, model: "sonnet" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdAt: now(),
        }),
      );
      for (const [index, messageId] of messages.entries()) {
        await system.run(
          system.engine.dispatch({
            type: "thread.message.assistant.complete",
            commandId: CommandId.make(`message-fork-restart-message-${index}`),
            threadId: sourceId,
            messageId,
            turnId,
            finalText: `Response ${index}`,
            createdAt: index === 0 ? now() : "2026-01-01T00:00:01.000Z",
          }),
        );
      }
      await system.run(
        system.engine.dispatch({
          type: "thread.turn.diff.complete",
          commandId: CommandId.make("message-fork-restart-checkpoint"),
          threadId: sourceId,
          turnId,
          completedAt: now(),
          checkpointRef: CheckpointRef.make("refs/cafe/fixture/turn/1"),
          status: "ready",
          files: [],
          assistantMessageId: messages[1]!,
          checkpointTurnCount: 1,
          createdAt: now(),
        }),
      );
      await system.run(
        system.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("message-fork-restart-session"),
          threadId: sourceId,
          session: {
            threadId: sourceId,
            status: "ready",
            providerName: "claudeAgent",
            providerInstanceId: instanceId,
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: now(),
          },
          createdAt: now(),
        }),
      );
      await system.dispose();
      system = await createPersistentOrchestrationSystem(dbPath, baseDir);
      const query = system.snapshotQuery;
      const shell = (await system.run(query.getCommandReadModel())).threads.find(
        (t) => t.id === sourceId,
      )!;
      expect(shell.messages).toEqual([]);
      expect(shell.checkpoints).toEqual([]);
      const sourceBefore = Option.getOrThrow(await system.run(query.getThreadDetailById(sourceId)));
      for (const [index, sourceMessageId] of messages.entries()) {
        const targetId = ThreadId.make(`message-fork-restart-target-${index}`);
        const command = {
          type: "thread.fork.commit" as const,
          commandId: CommandId.make(`message-fork-restart-commit-${index}`),
          sourceThreadId: sourceId,
          targetThreadId: targetId,
          sourceVersion: await system.run(readThreadForkSourceVersion(system.sql, sourceId)),
          messageCutoff: {
            sourceMessageId,
            turnId,
            retainedTurnCount: 1,
            includesCompleteTurn: index === 1,
          },
          retainedMessageIds: messages.slice(0, index + 1),
          title: "Fork",
          createdAt: now(),
          session: {
            threadId: targetId,
            status: "stopped" as const,
            providerName: "claudeAgent" as const,
            providerInstanceId: instanceId,
            runtimeMode: "full-access" as const,
            activeTurnId: null,
            lastError: null,
            updatedAt: now(),
          },
        };
        const receipt = await system.run(system.engine.dispatch(command));
        expect(await system.run(system.engine.dispatch(command))).toEqual(receipt);
        const target = Option.getOrThrow(await system.run(query.getThreadDetailById(targetId)));
        expect(target.messages.map((m) => m.id)).toEqual(
          messages.slice(0, index + 1).map((id) => `copy:${targetId}:${id}`),
        );
        expect(target.checkpoints).toHaveLength(index);
        expect(target.latestTurn?.state).toBe("interrupted");
        expect(target.session?.status).toBe("stopped");
      }
      expect(Option.getOrThrow(await system.run(query.getThreadDetailById(sourceId)))).toEqual(
        sourceBefore,
      );
    } finally {
      await system?.dispose();
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  });

  it("rejects delayed native-fork publication after source or project authority changes", async () => {
    const system = await createOrchestrationSystem();
    const source = ThreadId.make("fork-race-source");
    const project = ProjectId.make("fork-race-project");
    const createdAt = now();
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const dispatch = (command: OrchestrationCommand) => system.run(system.engine.dispatch(command));
    try {
      await dispatch({
        type: "project.create",
        commandId: CommandId.make("fork-race-project"),
        projectId: project,
        title: "Project",
        workspaceRoot: "/fixture/root",
        createdAt,
      });
      await dispatch({
        type: "thread.create",
        commandId: CommandId.make("fork-race-source"),
        threadId: source,
        projectId: project,
        title: "Source",
        modelSelection: { instanceId, model: "sonnet" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdAt,
      });
      const [versionSql, versionParameters] = threadForkSourceVersionStatement(
        system.sql,
        source,
      ).compile();
      const queryPlan = await system.run(
        system.sql.unsafe<{ detail: string }>(
          `EXPLAIN QUERY PLAN ${versionSql}`,
          versionParameters,
        ),
      );
      expect(
        queryPlan.filter((row) =>
          row.detail.includes(
            "SEARCH orchestration_events USING COVERING INDEX idx_orch_events_stream_sequence (aggregate_kind=? AND stream_id=?)",
          ),
        ),
      ).toHaveLength(2);
      expect(
        queryPlan.some((row) => /SCAN orchestration_events|USE TEMP B-TREE/.test(row.detail)),
      ).toBe(false);
      const mutations: ReadonlyArray<OrchestrationCommand> = [
        {
          type: "thread.meta.update",
          commandId: CommandId.make("fork-race-worktree"),
          threadId: source,
          worktreePath: "/fixture/other",
          branch: "other",
        },
        {
          type: "thread.meta.update",
          commandId: CommandId.make("fork-race-model"),
          threadId: source,
          modelSelection: { instanceId, model: "opus" },
        },
        {
          type: "thread.runtime-mode.set",
          commandId: CommandId.make("fork-race-runtime"),
          threadId: source,
          runtimeMode: "full-access",
          createdAt,
        },
        {
          type: "thread.interaction-mode.set",
          commandId: CommandId.make("fork-race-mode"),
          threadId: source,
          interactionMode: "default",
          createdAt,
        },
        {
          type: "thread.meta.update",
          commandId: CommandId.make("fork-race-limits"),
          threadId: source,
          subagentLimits: { claude: 2 },
        },
        {
          type: "project.meta.update",
          commandId: CommandId.make("fork-race-project-root"),
          projectId: project,
          workspaceRoot: "/fixture/moved",
        },
        {
          type: "project.meta.update",
          commandId: CommandId.make("fork-race-extra-root"),
          projectId: project,
          additionalWorkspaceRoots: ["/fixture/extra"],
        },
        {
          type: "thread.meta.update",
          commandId: CommandId.make("fork-race-project-detach"),
          threadId: source,
          projectId: null,
        },
        {
          type: "thread.turn.start",
          commandId: CommandId.make("fork-race-prompt"),
          threadId: source,
          message: {
            messageId: MessageId.make("fork-race-prompt"),
            role: "user",
            text: "A newer source message",
            attachments: [],
          },
          interactionMode: "default",
          runtimeMode: "full-access",
          createdAt,
        },
      ];
      for (const [index, mutation] of mutations.entries()) {
        const sourceVersion = await system.run(readThreadForkSourceVersion(system.sql, source));
        await dispatch(mutation);
        const target = ThreadId.make(`fork-race-target-${index}`);
        const result = await system.run(
          system.engine
            .dispatch({
              type: "thread.fork.commit",
              commandId: CommandId.make(`fork-race-commit-${index}`),
              sourceThreadId: source,
              targetThreadId: target,
              sourceVersion,
              title: "Fork",
              createdAt,
              session: {
                threadId: target,
                status: "stopped",
                providerName: "claudeAgent",
                providerInstanceId: instanceId,
                runtimeMode: "full-access",
                activeTurnId: null,
                lastError: null,
                updatedAt: createdAt,
              },
            })
            .pipe(Effect.exit),
        );
        expect(result._tag).toBe("Failure");
        expect((await system.readModel()).threads.some((thread) => thread.id === target)).toBe(
          false,
        );
      }
      await system.run(system.sql`WITH RECURSIVE entries(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM entries WHERE n < 2001)
        INSERT INTO projection_thread_messages (message_id, thread_id, turn_id, role, text, attachments_json, is_streaming, created_at, updated_at)
        SELECT 'old-fork-message-' || n, ${source}, 'old-turn', 'assistant', 'Synthetic', '[]', 0, ${createdAt}, ${createdAt} FROM entries`);
      expect(await system.run(system.snapshotQuery.getThreadForkMessageCount(source))).toBe(2001);
      expect(
        Option.getOrThrow(await system.run(system.snapshotQuery.getThreadDetailById(source)))
          .messages,
      ).toHaveLength(2000);
    } finally {
      await system.dispose();
    }
  });

  it("commits a provider-native fork as one same-workspace thread transaction", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = "2026-08-21T12:00:00.000Z";
    const projectId = asProjectId("project-native-fork");
    const sourceThreadId = ThreadId.make("thread-native-fork-source");
    const targetThreadId = ThreadId.make("thread-native-fork-target");

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-native-fork-project"),
        projectId,
        title: "Native Fork Project",
        workspaceRoot: "/tmp/native-fork-project",
        defaultModelSelection: null,
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-native-fork-source"),
        threadId: sourceThreadId,
        projectId,
        title: "Source",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.5",
        },
        interactionMode: "default",
        runtimeMode: "full-access",
        branch: "feature/native-fork",
        worktreePath: "/tmp/native-fork-project",
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-native-fork-source-turn"),
        threadId: sourceThreadId,
        message: {
          messageId: asMessageId("message-native-fork-source"),
          role: "user",
          text: "Preserve this context",
          attachments: [],
        },
        interactionMode: "default",
        runtimeMode: "full-access",
        createdAt: "2026-08-21T12:00:00.500Z",
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-native-fork-source-ready"),
        threadId: sourceThreadId,
        session: {
          threadId: sourceThreadId,
          status: "ready",
          providerName: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: "2026-08-21T12:00:00.750Z",
        },
        createdAt: "2026-08-21T12:00:00.750Z",
      }),
    );
    const sourceVersion = await system.run(readThreadForkSourceVersion(system.sql, sourceThreadId));
    // Other conversations may stream or change while a native fork prepares.
    // Only events for this source or its project invalidate its authority.
    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("unrelated-fork-thread"),
        threadId: ThreadId.make("unrelated-fork-thread"),
        projectId: null,
        title: "Unrelated",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.fork.commit",
        sourceVersion,
        commandId: CommandId.make("cmd-native-fork-commit"),
        sourceThreadId,
        targetThreadId,
        title: "Source (fork)",
        createdAt: "2026-08-21T12:00:01.000Z",
        session: {
          threadId: targetThreadId,
          status: "stopped",
          providerName: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: "2026-08-21T12:00:01.000Z",
        },
      }),
    );

    const snapshot = await system.readModel();
    const source = snapshot.threads.find((thread) => thread.id === sourceThreadId);
    const target = snapshot.threads.find((thread) => thread.id === targetThreadId);
    expect(source?.title).toBe("Source");
    expect(source?.session?.status).toBe("ready");
    expect(target).toMatchObject({
      title: "Source (fork)",
      projectId,
      branch: "feature/native-fork",
      worktreePath: "/tmp/native-fork-project",
      runtimeMode: "full-access",
      interactionMode: "default",
      session: {
        threadId: targetThreadId,
        status: "stopped",
        providerName: "codex",
        providerInstanceId: "codex",
      },
    });
    expect(target?.messages).toEqual([
      expect.objectContaining({
        id: "copy:thread-native-fork-target:message-native-fork-source",
        role: "user",
        text: "Preserve this context",
        streaming: false,
      }),
    ]);

    const eventTypes = await system.run(
      Stream.runCollect(engine.readEvents(0)).pipe(
        Effect.map((events) => Array.from(events, (event) => event.type)),
      ),
    );
    expect(eventTypes.slice(-3)).toEqual(["thread.created", "thread.forked", "thread.session-set"]);
    await system.dispose();
  });

  it("streams persisted domain events in order", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = now();

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-stream-create"),
        projectId: asProjectId("project-stream"),
        title: "Stream Project",
        workspaceRoot: "/tmp/project-stream",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );

    const eventTypes = await system.run(
      Effect.gen(function* () {
        const pull = yield* Stream.toPull(engine.streamDomainEvents);
        const firstPull = yield* Effect.forkChild(pull);
        // The pull fiber acquires the hot PubSub subscription during this deterministic
        // scheduler handoff, before either command can publish its event.
        yield* Effect.yieldNow;
        yield* engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-stream-thread-create"),
          threadId: ThreadId.make("thread-stream"),
          projectId: asProjectId("project-stream"),
          title: "domain-stream",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "full-access",
          branch: null,
          worktreePath: null,
          createdAt,
        });
        yield* engine.dispatch({
          type: "thread.meta.update",
          commandId: CommandId.make("cmd-stream-thread-update"),
          threadId: ThreadId.make("thread-stream"),
          title: "domain-stream-updated",
        });
        const eventTypes = Array.from(yield* Fiber.join(firstPull), (event) => event.type);
        while (eventTypes.length < 2) {
          eventTypes.push(...Array.from(yield* pull, (event) => event.type));
        }
        return eventTypes;
      }).pipe(Effect.scoped),
    );

    expect(Array.from(eventTypes)).toEqual(["thread.created", "thread.meta-updated"]);
    await system.dispose();
  });

  it("stores completed checkpoint summaries even when no files changed", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = now();

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-turn-diff-create"),
        projectId: asProjectId("project-turn-diff"),
        title: "Turn Diff Project",
        workspaceRoot: "/tmp/project-turn-diff",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-turn-diff-create"),
        threadId: ThreadId.make("thread-turn-diff"),
        projectId: asProjectId("project-turn-diff"),
        title: "Turn diff thread",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.turn.diff.complete",
        commandId: CommandId.make("cmd-turn-diff-complete"),
        threadId: ThreadId.make("thread-turn-diff"),
        turnId: asTurnId("turn-1"),
        completedAt: createdAt,
        checkpointRef: asCheckpointRef("refs/t3/checkpoints/thread-turn-diff/turn/1"),
        status: "ready",
        files: [],
        checkpointTurnCount: 1,
        createdAt,
      }),
    );

    const thread = (await system.readModel()).threads.find(
      (entry) => entry.id === "thread-turn-diff",
    );
    expect(thread?.checkpoints).toEqual([
      {
        turnId: asTurnId("turn-1"),
        checkpointTurnCount: 1,
        checkpointRef: asCheckpointRef("refs/t3/checkpoints/thread-turn-diff/turn/1"),
        status: "ready",
        files: [],
        assistantMessageId: null,
        completedAt: createdAt,
      },
    ]);
    await system.dispose();
  });

  it("keeps processing queued commands after a storage failure", async () => {
    type StoredEvent =
      ReturnType<OrchestrationEventStoreShape["append"]> extends Effect.Effect<infer A, any, any>
        ? A
        : never;
    const events: StoredEvent[] = [];
    let nextSequence = 1;
    let shouldFailFirstAppend = true;

    const flakyStore: OrchestrationEventStoreShape = {
      append(event) {
        if (shouldFailFirstAppend && event.commandId === CommandId.make("cmd-flaky-1")) {
          shouldFailFirstAppend = false;
          return Effect.fail(
            new PersistenceSqlError({
              operation: "test.append",
              detail: "append failed",
            }),
          );
        }
        const savedEvent = {
          ...event,
          sequence: nextSequence,
        } as StoredEvent;
        nextSequence += 1;
        events.push(savedEvent);
        return Effect.succeed(savedEvent);
      },
      readFromSequence(sequenceExclusive) {
        return Stream.fromIterable(events.filter((event) => event.sequence > sequenceExclusive));
      },
      readAll() {
        return Stream.fromIterable(events);
      },
    };

    const ServerConfigLayer = ServerConfig.layerTest(process.cwd(), {
      prefix: "t3-orchestration-engine-test-",
    });

    const runtime = ManagedRuntime.make(
      OrchestrationEngineLive.pipe(
        Layer.provide(OrchestrationProjectionSnapshotQueryLive),
        Layer.provide(OrchestrationProjectionPipelineLive),
        Layer.provide(Layer.succeed(OrchestrationEventStore, flakyStore)),
        Layer.provide(OrchestrationCommandReceiptRepositoryLive),
        Layer.provide(RepositoryIdentityResolverLive),
        Layer.provide(SqlitePersistenceTest),
        Layer.provideMerge(ServerConfigLayer),
        Layer.provideMerge(NodeServices.layer),
      ),
    );
    const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
    const createdAt = now();

    await runtime.runPromise(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-flaky-create"),
        projectId: asProjectId("project-flaky"),
        title: "Flaky Project",
        workspaceRoot: "/tmp/project-flaky",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );

    await expect(
      runtime.runPromise(
        engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-flaky-1"),
          threadId: ThreadId.make("thread-flaky-fail"),
          projectId: asProjectId("project-flaky"),
          title: "flaky-fail",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "full-access",
          branch: null,
          worktreePath: null,
          createdAt,
        }),
      ),
    ).rejects.toThrow("append failed");

    const result = await runtime.runPromise(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-flaky-2"),
        threadId: ThreadId.make("thread-flaky-ok"),
        projectId: asProjectId("project-flaky"),
        title: "flaky-ok",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );

    expect(result.sequence).toBe(2);
    const eventsAfterRetry = await runtime.runPromise(
      Stream.runCollect(engine.readEvents(0)).pipe(
        Effect.map((chunk): OrchestrationEvent[] => Array.from(chunk)),
      ),
    );
    expect(eventsAfterRetry.map((event) => event.type)).toEqual([
      "project.created",
      "thread.created",
    ]);
    await runtime.dispose();
  });

  it("rolls back all events for a multi-event command when projection fails mid-dispatch", async () => {
    let shouldFailRequestedProjection = true;
    const flakyProjectionPipeline: OrchestrationProjectionPipelineShape = {
      bootstrap: Effect.void,
      projectEvent: (event) => {
        if (
          shouldFailRequestedProjection &&
          event.commandId === CommandId.make("cmd-turn-start-atomic") &&
          event.type === "thread.turn-start-requested"
        ) {
          shouldFailRequestedProjection = false;
          return Effect.fail(
            new PersistenceSqlError({
              operation: "test.projection",
              detail: "projection failed",
            }),
          );
        }
        return Effect.void;
      },
    };

    const runtime = ManagedRuntime.make(
      OrchestrationEngineLive.pipe(
        Layer.provide(OrchestrationProjectionSnapshotQueryLive),
        Layer.provide(Layer.succeed(OrchestrationProjectionPipeline, flakyProjectionPipeline)),
        Layer.provide(OrchestrationEventStoreLive),
        Layer.provide(OrchestrationCommandReceiptRepositoryLive),
        Layer.provide(RepositoryIdentityResolverLive),
        Layer.provide(SqlitePersistenceTest),
        Layer.provide(NodeServices.layer),
      ),
    );
    const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
    const createdAt = now();

    await runtime.runPromise(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-atomic-create"),
        projectId: asProjectId("project-atomic"),
        title: "Atomic Project",
        workspaceRoot: "/tmp/project-atomic",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await runtime.runPromise(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-atomic-create"),
        threadId: ThreadId.make("thread-atomic"),
        projectId: asProjectId("project-atomic"),
        title: "atomic",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );

    const turnStartCommand = {
      type: "thread.turn.start" as const,
      commandId: CommandId.make("cmd-turn-start-atomic"),
      threadId: ThreadId.make("thread-atomic"),
      message: {
        messageId: asMessageId("msg-atomic-1"),
        role: "user" as const,
        text: "hello",
        attachments: [],
      },
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      runtimeMode: "full-access" as const,
      createdAt,
    };

    await expect(runtime.runPromise(engine.dispatch(turnStartCommand))).rejects.toThrow(
      "projection failed",
    );

    const eventsAfterFailure = await runtime.runPromise(
      Stream.runCollect(engine.readEvents(0)).pipe(
        Effect.map((chunk): OrchestrationEvent[] => Array.from(chunk)),
      ),
    );
    expect(eventsAfterFailure.map((event) => event.type)).toEqual([
      "project.created",
      "thread.created",
    ]);

    const retryResult = await runtime.runPromise(engine.dispatch(turnStartCommand));
    expect(retryResult.sequence).toBe(4);

    const eventsAfterRetry = await runtime.runPromise(
      Stream.runCollect(engine.readEvents(0)).pipe(
        Effect.map((chunk): OrchestrationEvent[] => Array.from(chunk)),
      ),
    );
    expect(eventsAfterRetry.map((event) => event.type)).toEqual([
      "project.created",
      "thread.created",
      "thread.message-sent",
      "thread.turn-start-requested",
    ]);
    expect(
      eventsAfterRetry.filter((event) => event.commandId === turnStartCommand.commandId),
    ).toHaveLength(2);

    await runtime.dispose();
  });

  it("reconciles command state when append persists but projection fails", async () => {
    type StoredEvent =
      ReturnType<OrchestrationEventStoreShape["append"]> extends Effect.Effect<infer A, any, any>
        ? A
        : never;
    const events: StoredEvent[] = [];
    let nextSequence = 1;

    const nonTransactionalStore: OrchestrationEventStoreShape = {
      append(event) {
        const savedEvent = {
          ...event,
          sequence: nextSequence,
        } as StoredEvent;
        nextSequence += 1;
        events.push(savedEvent);
        return Effect.succeed(savedEvent);
      },
      readFromSequence(sequenceExclusive) {
        return Stream.fromIterable(events.filter((event) => event.sequence > sequenceExclusive));
      },
      readAll() {
        return Stream.fromIterable(events);
      },
    };

    let shouldFailProjection = true;
    const flakyProjectionPipeline: OrchestrationProjectionPipelineShape = {
      bootstrap: Effect.void,
      projectEvent: (event) => {
        if (
          shouldFailProjection &&
          event.commandId === CommandId.make("cmd-thread-archive-sync-fail")
        ) {
          shouldFailProjection = false;
          return Effect.fail(
            new PersistenceSqlError({
              operation: "test.projection",
              detail: "projection failed",
            }),
          );
        }
        return Effect.void;
      },
    };

    const runtime = ManagedRuntime.make(
      OrchestrationEngineLive.pipe(
        Layer.provide(OrchestrationProjectionSnapshotQueryLive),
        Layer.provide(Layer.succeed(OrchestrationProjectionPipeline, flakyProjectionPipeline)),
        Layer.provide(Layer.succeed(OrchestrationEventStore, nonTransactionalStore)),
        Layer.provide(OrchestrationCommandReceiptRepositoryLive),
        Layer.provide(RepositoryIdentityResolverLive),
        Layer.provide(SqlitePersistenceTest),
        Layer.provide(NodeServices.layer),
      ),
    );
    const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
    const createdAt = now();

    await runtime.runPromise(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-sync-create"),
        projectId: asProjectId("project-sync"),
        title: "Sync Project",
        workspaceRoot: "/tmp/project-sync",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await runtime.runPromise(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-sync-create"),
        threadId: ThreadId.make("thread-sync"),
        projectId: asProjectId("project-sync"),
        title: "sync-before",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );

    await expect(
      runtime.runPromise(
        engine.dispatch({
          type: "thread.archive",
          commandId: CommandId.make("cmd-thread-archive-sync-fail"),
          threadId: ThreadId.make("thread-sync"),
        }),
      ),
    ).rejects.toThrow("projection failed");

    await expect(
      runtime.runPromise(
        engine.dispatch({
          type: "thread.archive",
          commandId: CommandId.make("cmd-thread-archive-sync-retry"),
          threadId: ThreadId.make("thread-sync"),
        }),
      ),
    ).rejects.toThrow("already archived");

    await runtime.dispose();
  });

  it("fails command dispatch when command invariants are violated", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;

    await expect(
      system.run(
        engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-invariant-missing-thread"),
          threadId: ThreadId.make("thread-missing"),
          message: {
            messageId: asMessageId("msg-missing"),
            role: "user",
            text: "hello",
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "full-access",
          createdAt: now(),
        }),
      ),
    ).rejects.toThrow("Thread 'thread-missing' does not exist");

    await system.dispose();
  });

  it("rejects duplicate thread creation", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = now();

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-duplicate-create"),
        projectId: asProjectId("project-duplicate"),
        title: "Duplicate Project",
        workspaceRoot: "/tmp/project-duplicate",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );

    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-duplicate-1"),
        threadId: ThreadId.make("thread-duplicate"),
        projectId: asProjectId("project-duplicate"),
        title: "duplicate",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );

    await expect(
      system.run(
        engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-thread-duplicate-2"),
          threadId: ThreadId.make("thread-duplicate"),
          projectId: asProjectId("project-duplicate"),
          title: "duplicate",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "full-access",
          branch: null,
          worktreePath: null,
          createdAt,
        }),
      ),
    ).rejects.toThrow("already exists");

    await system.dispose();
  });

  it("linearizes hard deletion in the command FIFO and permanently rejects the old identity", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = now();
    const projectId = asProjectId("project-hard-delete-engine");
    const targetThreadId = ThreadId.make("thread-hard-delete-engine");
    const survivorThreadId = ThreadId.make("thread-hard-delete-survivor");

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-hard-delete-project-create"),
        projectId,
        title: "Hard delete project",
        workspaceRoot: "/tmp/project-hard-delete-engine",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );

    for (const [threadId, suffix] of [
      [targetThreadId, "target"],
      [survivorThreadId, "survivor"],
    ] as const) {
      await system.run(
        engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`cmd-hard-delete-thread-create-${suffix}`),
          threadId,
          projectId,
          title: suffix,
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "full-access",
          branch: null,
          worktreePath: null,
          createdAt,
        }),
      );
    }

    // This control envelope shares the exact FIFO used by dispatch. Once it
    // resolves, no later command can decide against the stale in-memory thread.
    await system.run(engine.retireThreadForHardDelete({ threadId: targetThreadId }));

    await expect(
      system.run(
        engine.dispatch({
          type: "thread.meta.update",
          commandId: CommandId.make("cmd-hard-delete-target-after-fence"),
          threadId: targetThreadId,
          title: "must not return",
        }),
      ),
    ).rejects.toThrow("Thread identity is permanently retired");

    // Even an exact replay of a previously accepted command must reject after
    // the retirement boundary; receipt lookup cannot bypass the fence while
    // file cleanup is running before the purge envelope.
    await expect(
      system.run(
        engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-hard-delete-thread-create-target"),
          threadId: targetThreadId,
          projectId,
          title: "target",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "full-access",
          branch: null,
          worktreePath: null,
          createdAt,
        }),
      ),
    ).rejects.toThrow("permanently retired");

    await system.run(
      engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-hard-delete-survivor-after-fence"),
        threadId: survivorThreadId,
        title: "survivor updated",
      }),
    );
    await system.run(engine.purgeHardDeletedThread({ threadId: targetThreadId }));

    const snapshot = await system.readModel();
    expect(snapshot.threads.some((thread) => thread.id === targetThreadId)).toBe(false);
    expect(snapshot.threads.find((thread) => thread.id === survivorThreadId)?.title).toBe(
      "survivor updated",
    );

    // The durable tombstone also blocks the only command whose ordinary
    // missing-thread invariant would otherwise permit same-id recreation.
    await expect(
      system.run(
        engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-hard-delete-recreate"),
          threadId: targetThreadId,
          projectId,
          title: "recreated",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "full-access",
          branch: null,
          worktreePath: null,
          createdAt,
        }),
      ),
    ).rejects.toThrow("Failed to execute OrchestrationEventStore.append:insert");

    const events = await system.run(Stream.runCollect(engine.readEvents(0)));
    expect(Array.from(events).some((event) => event.aggregateId === targetThreadId)).toBe(false);

    await system.dispose();
  });

  it("keeps commandReadModel lean across message streams, tool activities, and checkpoints", async () => {
    const projectId = ProjectId.make("project-lean-rm");
    const threadId = ThreadId.make("thread-lean-rm");
    const turnId = TurnId.make("turn-lean-rm");
    const t0 = "2026-06-01T00:00:00.000Z";
    const t1 = "2026-06-01T00:00:01.000Z";
    const t2 = "2026-06-01T00:00:02.000Z";
    const t3 = "2026-06-01T00:00:03.000Z";
    const t4 = "2026-06-01T00:00:04.000Z";

    let model = createEmptyReadModel(t0);
    model = await Effect.runPromise(
      projectCommandReadModelEvent(model, {
        sequence: 1,
        eventId: EventId.make("evt-lean-1"),
        type: "thread.created",
        aggregateKind: "thread",
        aggregateId: threadId,
        occurredAt: t0,
        commandId: CommandId.make("cmd-lean-1"),
        causationEventId: null,
        correlationId: null,
        metadata: {},
        payload: {
          threadId,
          projectId,
          title: "Lean Thread",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          runtimeMode: "full-access",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          branch: null,
          worktreePath: null,
          createdAt: t0,
          updatedAt: t0,
        },
      }),
    );

    // Streaming message bodies are omitted while sequence & updatedAt advance.
    model = await Effect.runPromise(
      projectCommandReadModelEvent(model, {
        sequence: 2,
        eventId: EventId.make("evt-lean-2"),
        type: "thread.message-sent",
        aggregateKind: "thread",
        aggregateId: threadId,
        occurredAt: t1,
        commandId: CommandId.make("cmd-lean-2"),
        causationEventId: null,
        correlationId: null,
        metadata: {},
        payload: {
          threadId,
          messageId: MessageId.make("msg-lean-1"),
          role: "assistant",
          text: "huge streamed chunk",
          turnId,
          streaming: true,
          createdAt: t1,
          updatedAt: t1,
        },
      }),
    );
    expect(model.snapshotSequence).toBe(2);
    expect(model.threads[0]?.messages).toEqual([]);
    expect(model.threads[0]?.updatedAt).toBe(t1);

    // Non-question tool activities are omitted, while user-input.requested is retained.
    model = await Effect.runPromise(
      projectCommandReadModelEvent(model, {
        sequence: 3,
        eventId: EventId.make("evt-lean-3"),
        type: "thread.activity-appended",
        aggregateKind: "thread",
        aggregateId: threadId,
        occurredAt: t2,
        commandId: CommandId.make("cmd-lean-3"),
        causationEventId: null,
        correlationId: null,
        metadata: {},
        payload: {
          threadId,
          activity: {
            id: EventId.make("act-tool-1"),
            tone: "tool",
            kind: "tool.completed",
            summary: "Ran large command",
            payload: { output: "x".repeat(4_096) },
            turnId,
            createdAt: t2,
          },
        },
      }),
    );
    expect(model.threads[0]?.activities).toEqual([]);

    model = await Effect.runPromise(
      projectCommandReadModelEvent(model, {
        sequence: 4,
        eventId: EventId.make("evt-lean-4"),
        type: "thread.activity-appended",
        aggregateKind: "thread",
        aggregateId: threadId,
        occurredAt: t3,
        commandId: CommandId.make("cmd-lean-4"),
        causationEventId: null,
        correlationId: null,
        metadata: {},
        payload: {
          threadId,
          activity: {
            id: EventId.make("act-question-1"),
            tone: "info",
            kind: "user-input.requested",
            summary: "Question",
            payload: { requestId: ApprovalRequestId.make("req-lean-1") },
            turnId,
            createdAt: t3,
          },
        },
      }),
    );
    expect(model.threads[0]?.activities.map((entry) => entry.kind)).toEqual([
      "user-input.requested",
    ]);

    // Checkpoints retain turn metadata (for revert) with files stripped.
    model = await Effect.runPromise(
      projectCommandReadModelEvent(model, {
        sequence: 5,
        eventId: EventId.make("evt-lean-5"),
        type: "thread.turn-diff-completed",
        aggregateKind: "thread",
        aggregateId: threadId,
        occurredAt: t4,
        commandId: CommandId.make("cmd-lean-5"),
        causationEventId: null,
        correlationId: null,
        metadata: {},
        payload: {
          threadId,
          turnId,
          checkpointTurnCount: 1,
          checkpointRef: CheckpointRef.make("refs/cafe/checkpoints/1"),
          status: "ready",
          files: [{ path: "src/index.ts", kind: "modified", additions: 10, deletions: 2 }],
          assistantMessageId: MessageId.make("msg-lean-1"),
          completedAt: t4,
        },
      }),
    );
    expect(model.threads[0]?.checkpoints).toHaveLength(1);
    expect(model.threads[0]?.checkpoints[0]?.turnId).toBe(turnId);
    expect(model.threads[0]?.checkpoints[0]?.files).toEqual([]);
  });

  it("rejects unprepared Cafe Secrets on follow-up enqueue/update and guards writer-locked dispatch & idempotent no-op receipts", async (test) => {
    let acquisition: ReturnType<typeof createOrchestrationSystem> | undefined;
    test.onTestFinished(async () => {
      if (acquisition) await (await acquisition).dispose();
    });
    acquisition = createOrchestrationSystem();
    const system = await acquisition;
    const threadId = ThreadId.make("thread-follow-up-engine-guards");
    const projectId = asProjectId("project-follow-up-engine-guards");
    const instanceId = ProviderInstanceId.make("codex");
    const t0 = now();

    await system.run(
      system.engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-fu-guard-project"),
        projectId,
        title: "Follow-up guards",
        workspaceRoot: "/tmp/follow-up-guards",
        createdAt: t0,
      }),
    );
    await system.run(
      system.engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-fu-guard-thread"),
        threadId,
        projectId,
        title: "Follow-up guards thread",
        modelSelection: { instanceId, model: "gpt-5-codex" },
        runtimeMode: "full-access",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        branch: null,
        worktreePath: null,
        createdAt: t0,
      }),
    );

    const beforeSecretSnap = await system.readModel();
    await expect(
      system.run(
        system.engine.dispatch({
          type: "thread.follow-up.enqueue",
          commandId: CommandId.make("cmd-fu-raw-secret-enqueue"),
          threadId,
          itemId: FollowUpQueueItemId.make("fu-secret"),
          promptText: "raw [sec:must-not-admit]",
          attachments: [],
          modelSelection: { instanceId, model: "gpt-5-codex" },
          runtimeMode: "full-access",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          createdAt: t0,
        }),
      ),
    ).rejects.toThrow("must be prepared");
    expect((await system.readModel()).snapshotSequence).toBe(beforeSecretSnap.snapshotSequence);

    // Enqueue valid follow-up while turn is running.
    await system.run(
      system.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-fu-active-turn"),
        threadId,
        message: {
          messageId: asMessageId("msg-active-1"),
          role: "user",
          text: "Active turn",
          attachments: [],
        },
        runtimeMode: "full-access",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );

    const itemId = FollowUpQueueItemId.make("fu-item-1");
    await system.run(
      system.engine.dispatch({
        type: "thread.follow-up.enqueue",
        commandId: CommandId.make("cmd-fu-enqueue-1"),
        threadId,
        itemId,
        promptText: "Queued prompt 1",
        attachments: [],
        modelSelection: { instanceId, model: "gpt-5-codex" },
        runtimeMode: "full-access",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );

    await expect(
      system.run(
        system.engine.dispatch({
          type: "thread.follow-up.update",
          commandId: CommandId.make("cmd-fu-raw-secret-update"),
          threadId,
          itemId,
          expectedRevision: 1,
          promptText: "raw update [sec:must-not-admit]",
          attachments: [],
          modelSelection: { instanceId, model: "gpt-5-codex" },
          runtimeMode: "full-access",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          updatedAt: "2026-01-01T00:00:02.100Z",
        }),
      ),
    ).rejects.toThrow("must be prepared");

    // No-op resume on clean unpaused queue records accepted receipt cleanly without sequence change.
    const preNoopSnap = await system.readModel();
    const noopResume = await system.run(
      system.engine.dispatch({
        type: "thread.follow-up.resume",
        commandId: CommandId.make("cmd-fu-noop-resume"),
        threadId,
        resumedAt: "2026-01-01T00:00:02.200Z",
      }),
    );
    expect(noopResume.sequence).toBe(preNoopSnap.snapshotSequence);
    const receiptRows = await system.run(
      system.sql<{ readonly status: string }>`
        SELECT status FROM orchestration_command_receipts WHERE command_id = 'cmd-fu-noop-resume'
      `,
    );
    expect(receiptRows).toEqual([{ status: "accepted" }]);

    const readControlSeq = async () => {
      const rows = await system.run(
        system.sql<{ readonly sequence: number }>`
          SELECT sequence FROM orchestration_runtime_recovery_controls
          WHERE thread_id = ${threadId} ORDER BY sequence DESC LIMIT 1
        `,
      );
      return rows[0]?.sequence ?? 0;
    };

    // Dispatch rejects while active turn is unsettled.
    await expect(
      system.run(
        system.engine.dispatch({
          type: "thread.follow-up.dispatch",
          commandId: CommandId.make("server:fu-dispatch-busy-turn"),
          threadId,
          itemId,
          expectedRevision: 1,
          expectedControlSequence: await readControlSeq(),
          createdAt: "2026-01-01T00:00:03.000Z",
        }),
      ),
    ).rejects.toThrow("waiting for an idle chat");

    // Interrupt turn (pauses queue), then verify paused rejection and goal rejection after resume.
    await system.run(
      system.engine.dispatch({
        type: "thread.turn.interrupt",
        commandId: CommandId.make("cmd-fu-manual-interrupt"),
        threadId,
        createdAt: "2026-01-01T00:00:04.000Z",
      }),
    );
    await system.run(
      system.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-fu-session-ready"),
        threadId,
        session: {
          threadId,
          status: "ready",
          providerName: "codex",
          providerInstanceId: instanceId,
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: "2026-01-01T00:00:04.500Z",
        },
        createdAt: "2026-01-01T00:00:04.500Z",
      }),
    );

    const controlSeq = await readControlSeq();

    await expect(
      system.run(
        system.engine.dispatch({
          type: "thread.follow-up.dispatch",
          commandId: CommandId.make("server:fu-dispatch-stale-seq"),
          threadId,
          itemId,
          expectedRevision: 1,
          expectedControlSequence: Math.max(0, controlSeq - 1),
          createdAt: "2026-01-01T00:00:05.000Z",
        }),
      ),
    ).rejects.toThrow("superseded by a newer thread control");

    await expect(
      system.run(
        system.engine.dispatch({
          type: "thread.follow-up.dispatch",
          commandId: CommandId.make("server:fu-dispatch-paused"),
          threadId,
          itemId,
          expectedRevision: 1,
          expectedControlSequence: controlSeq,
          createdAt: "2026-01-01T00:00:05.100Z",
        }),
      ),
    ).rejects.toThrow("inactive or paused chat");

    await system.run(
      system.engine.dispatch({
        type: "thread.follow-up.resume",
        commandId: CommandId.make("cmd-fu-resume-for-dispatch"),
        threadId,
        resumedAt: "2026-01-01T00:00:06.000Z",
      }),
    );

    // Block item, verify rejection, then resume item and dispatch once idle.
    await system.run(
      system.engine.dispatch({
        type: "thread.follow-up.block",
        commandId: CommandId.make("cmd-fu-block-1"),
        threadId,
        itemId,
        expectedRevision: 1,
        blockedCode: "provider-unavailable",
        blockedReason: "Temporary block",
        updatedAt: "2026-01-01T00:00:06.100Z",
      }),
    );
    await expect(
      system.run(
        system.engine.dispatch({
          type: "thread.follow-up.dispatch",
          commandId: CommandId.make("server:fu-dispatch-blocked"),
          threadId,
          itemId,
          expectedRevision: 2,
          expectedControlSequence: controlSeq,
          createdAt: "2026-01-01T00:00:06.200Z",
        }),
      ),
    ).rejects.toThrow("head item changed");

    await system.run(
      system.engine.dispatch({
        type: "thread.follow-up.resume",
        commandId: CommandId.make("cmd-fu-unblock-1"),
        threadId,
        itemId,
        resumedAt: "2026-01-01T00:00:06.300Z",
      }),
    );

    // Active goal in projection_thread_goals blocks dispatch; completing it unblocks dispatch.
    await system.run(
      system.engine.dispatch({
        type: "thread.goal.sync",
        commandId: CommandId.make("cmd-fu-active-goal"),
        threadId,
        goal: {
          threadId,
          objective: "Goal running",
          status: "active",
          tokenBudget: null,
          tokensUsed: 0,
          timeUsedSeconds: 0,
          createdAt: "2026-01-01T00:00:06.400Z",
          updatedAt: "2026-01-01T00:00:06.400Z",
        },
        createdAt: "2026-01-01T00:00:06.400Z",
      }),
    );
    await expect(
      system.run(
        system.engine.dispatch({
          type: "thread.follow-up.dispatch",
          commandId: CommandId.make("server:fu-dispatch-goal"),
          threadId,
          itemId,
          expectedRevision: 2,
          expectedControlSequence: controlSeq,
          createdAt: "2026-01-01T00:00:06.500Z",
        }),
      ),
    ).rejects.toThrow("waiting for an idle chat");

    await system.run(
      system.engine.dispatch({
        type: "thread.goal.sync",
        commandId: CommandId.make("cmd-fu-clear-goal"),
        threadId,
        goal: null,
        createdAt: "2026-01-01T00:00:06.600Z",
      }),
    );

    await system.run(
      system.engine.dispatch({
        type: "thread.follow-up.dispatch",
        commandId: CommandId.make("server:fu-dispatch-success"),
        threadId,
        itemId,
        expectedRevision: 2,
        expectedControlSequence: controlSeq,
        createdAt: "2026-01-01T00:00:07.000Z",
      }),
    );

    const afterDispatch = await system.readModel();
    const updatedThread = afterDispatch.threads.find((thread) => thread.id === threadId);
    expect(updatedThread?.queuedFollowUps).toBeUndefined();
    expect(updatedThread?.messages.some((message) => message.id === asMessageId(itemId))).toBe(
      true,
    );

    // No-op remove and clear record accepted receipts cleanly.
    const removeSnap = await system.readModel();
    const noopRemove = await system.run(
      system.engine.dispatch({
        type: "thread.follow-up.remove",
        commandId: CommandId.make("cmd-fu-noop-remove"),
        threadId,
        itemId,
        removedAt: "2026-01-01T00:00:08.000Z",
      }),
    );
    expect(noopRemove.sequence).toBe(removeSnap.snapshotSequence);
    const noopClear = await system.run(
      system.engine.dispatch({
        type: "thread.follow-up.clear",
        commandId: CommandId.make("cmd-fu-noop-clear"),
        threadId,
        clearedAt: "2026-01-01T00:00:08.100Z",
      }),
    );
    expect(noopClear.sequence).toBe(removeSnap.snapshotSequence);
    const noopReceipts = await system.run(
      system.sql<{ readonly command_id: string; readonly status: string }>`
        SELECT command_id, status FROM orchestration_command_receipts
        WHERE command_id IN ('cmd-fu-noop-remove', 'cmd-fu-noop-clear')
        ORDER BY command_id ASC
      `,
    );
    expect(noopReceipts).toEqual([
      { command_id: "cmd-fu-noop-clear", status: "accepted" },
      { command_id: "cmd-fu-noop-remove", status: "accepted" },
    ]);

    await system.dispose();
  });

  it("rejects follow-up enqueue when itemId collides with a persisted message while preserving command replay", async (test) => {
    let acquisition: ReturnType<typeof createOrchestrationSystem> | undefined;
    test.onTestFinished(async () => {
      if (acquisition) await (await acquisition).dispose();
    });
    acquisition = createOrchestrationSystem();
    const system = await acquisition;
    const threadId = ThreadId.make("thread-follow-up-identity-collision");
    const projectId = asProjectId("project-follow-up-identity-collision");
    const instanceId = ProviderInstanceId.make("codex");
    const t0 = now();

    await system.run(
      system.engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-fu-id-project"),
        projectId,
        title: "Follow-up identity",
        workspaceRoot: "/tmp/follow-up-identity",
        createdAt: t0,
      }),
    );
    await system.run(
      system.engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-fu-id-thread"),
        threadId,
        projectId,
        title: "Follow-up identity thread",
        modelSelection: { instanceId, model: "gpt-5-codex" },
        runtimeMode: "full-access",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        branch: null,
        worktreePath: null,
        createdAt: t0,
      }),
    );

    const persistedUserMessageId = asMessageId("msg-fu-id-user-1");
    await system.run(
      system.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-fu-id-user-turn"),
        threadId,
        message: {
          messageId: persistedUserMessageId,
          role: "user",
          text: "Already persisted user prompt",
          attachments: [],
        },
        runtimeMode: "full-access",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );

    const persistedAssistantMessageId = asMessageId("msg-fu-id-assistant-1");
    await system.run(
      system.engine.dispatch({
        type: "thread.message.assistant.complete",
        commandId: CommandId.make("cmd-fu-id-assistant-complete"),
        threadId,
        messageId: persistedAssistantMessageId,
        finalText: "Already persisted assistant reply",
        createdAt: "2026-01-01T00:00:01.500Z",
      }),
    );

    // Production commandReadModel deliberately leaves thread.messages empty.
    const commandReadModel = await system.run(system.snapshotQuery.getCommandReadModel());
    expect(commandReadModel.threads.find((thread) => thread.id === threadId)?.messages).toEqual([]);

    const beforeCollisionSeq = (await system.readModel()).snapshotSequence;

    // Colliding with an already-persisted user message rejects at enqueue without admitting the item.
    const userCollisionCmd = {
      type: "thread.follow-up.enqueue",
      commandId: CommandId.make("cmd-fu-id-collide-user"),
      threadId,
      itemId: FollowUpQueueItemId.make(persistedUserMessageId),
      promptText: "Colliding queued prompt",
      attachments: [],
      modelSelection: { instanceId, model: "gpt-5-codex" },
      runtimeMode: "full-access",
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      createdAt: "2026-01-01T00:00:02.000Z",
    } as const;
    const userCollisionError = await system.run(
      Effect.flip(system.engine.dispatch(userCollisionCmd)),
    );
    expect(userCollisionError._tag).toBe("OrchestrationCommandInvariantError");
    expect(userCollisionError.message).toContain("already exists");
    expect((await system.readModel()).snapshotSequence).toBe(beforeCollisionSeq);
    expect(
      (await system.readModel()).threads.find((thread) => thread.id === threadId)?.queuedFollowUps,
    ).toBeUndefined();

    // Replaying the rejected commandId preserves previously-rejected receipt semantics.
    const userCollisionReplayError = await system.run(
      Effect.flip(system.engine.dispatch(userCollisionCmd)),
    );
    expect(userCollisionReplayError._tag).toBe("OrchestrationCommandPreviouslyRejectedError");
    expect(userCollisionReplayError.message).toContain("already exists");

    // Colliding with an already-persisted assistant message also rejects as an invariant error.
    const assistantCollisionError = await system.run(
      Effect.flip(
        system.engine.dispatch({
          ...userCollisionCmd,
          commandId: CommandId.make("cmd-fu-id-collide-assistant"),
          itemId: FollowUpQueueItemId.make(persistedAssistantMessageId),
        }),
      ),
    );
    expect(assistantCollisionError._tag).toBe("OrchestrationCommandInvariantError");
    expect(assistantCollisionError.message).toContain("already exists");

    // Reverting removes projection_thread_messages rows, but orchestration_message_identities
    // retains the user message identity and must still block enqueue.
    const revertIntent = await system.run(
      system.engine.dispatch({
        type: "thread.checkpoint.revert",
        commandId: CommandId.make("cmd-fu-id-revert-intent"),
        threadId,
        turnCount: 0,
        createdAt: "2026-01-01T00:00:02.500Z",
      }),
    );
    await system.run(
      system.engine.dispatch({
        type: "thread.revert.complete",
        commandId: CommandId.make("server:cmd-fu-id-revert-complete"),
        threadId,
        turnCount: 0,
        expectedControlSequence: revertIntent.sequence,
        createdAt: "2026-01-01T00:00:02.600Z",
      }),
    );
    const projectedAfterRevert = await system.run(
      system.sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM projection_thread_messages WHERE thread_id = ${threadId}
      `,
    );
    expect(projectedAfterRevert[0]?.count).toBe(0);

    const revertedCollisionError = await system.run(
      Effect.flip(
        system.engine.dispatch({
          ...userCollisionCmd,
          commandId: CommandId.make("cmd-fu-id-collide-reverted-user"),
          itemId: FollowUpQueueItemId.make(persistedUserMessageId),
        }),
      ),
    );
    expect(revertedCollisionError._tag).toBe("OrchestrationCommandInvariantError");
    expect(revertedCollisionError.message).toContain("already exists");

    // An unrelated malformed projection row breaks full transcript hydration,
    // proving enqueue uses exact indexed identity lookups instead.
    await system.run(
      system.sql`
        INSERT INTO projection_thread_messages (
          message_id,
          thread_id,
          turn_id,
          role,
          text,
          attachments_json,
          is_streaming,
          created_at,
          updated_at
        )
        VALUES (
          'msg-fu-id-unrelated-malformed',
          ${threadId},
          NULL,
          'assistant',
          'unrelated',
          'invalid-unused-attachment-json',
          0,
          '2026-01-01T00:00:02.700Z',
          '2026-01-01T00:00:02.700Z'
        )
      `,
    );
    const fullHydrationError = await system.run(
      Effect.flip(system.snapshotQuery.getThreadDetailById(threadId)),
    );
    expect(fullHydrationError._tag).toBe("PersistenceDecodeError");

    // Fresh itemId succeeds without hydrating unrelated rows, and duplicate-command replay works.
    const freshItemId = FollowUpQueueItemId.make("fu-id-fresh-1");
    const freshEnqueueCmd = {
      type: "thread.follow-up.enqueue",
      commandId: CommandId.make("cmd-fu-id-fresh-enqueue"),
      threadId,
      itemId: freshItemId,
      promptText: "Fresh queued prompt",
      attachments: [],
      modelSelection: { instanceId, model: "gpt-5-codex" },
      runtimeMode: "full-access",
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      createdAt: "2026-01-01T00:00:03.000Z",
    } as const;
    const accepted = await system.run(system.engine.dispatch(freshEnqueueCmd));
    expect(accepted.sequence).toBeGreaterThan(beforeCollisionSeq);
    expect(await system.run(system.engine.dispatch(freshEnqueueCmd))).toEqual(accepted);

    // Clean up the synthetic malformed row, dispatch the queued follow-up so its itemId
    // becomes a persisted user message, and verify original commandId replay still succeeds
    // while a new commandId reusing that itemId is rejected at enqueue.
    await system.run(
      system.sql`
        DELETE FROM projection_thread_messages
        WHERE thread_id = ${threadId} AND message_id = 'msg-fu-id-unrelated-malformed'
      `,
    );
    await system.run(
      system.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-fu-id-session-ready"),
        threadId,
        session: {
          threadId,
          status: "ready",
          providerName: "codex",
          providerInstanceId: instanceId,
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: "2026-01-01T00:00:03.500Z",
        },
        createdAt: "2026-01-01T00:00:03.500Z",
      }),
    );
    await system.run(
      system.engine.dispatch({
        type: "thread.follow-up.resume",
        commandId: CommandId.make("cmd-fu-id-resume"),
        threadId,
        resumedAt: "2026-01-01T00:00:03.600Z",
      }),
    );
    const controlRows = await system.run(
      system.sql<{ readonly sequence: number }>`
        SELECT sequence FROM orchestration_runtime_recovery_controls
        WHERE thread_id = ${threadId} ORDER BY sequence DESC LIMIT 1
      `,
    );
    await system.run(
      system.engine.dispatch({
        type: "thread.follow-up.dispatch",
        commandId: CommandId.make("server:cmd-fu-id-dispatch-fresh"),
        threadId,
        itemId: freshItemId,
        expectedRevision: 1,
        expectedControlSequence: controlRows[0]?.sequence ?? 0,
        createdAt: "2026-01-01T00:00:04.000Z",
      }),
    );

    expect(await system.run(system.engine.dispatch(freshEnqueueCmd))).toEqual(accepted);

    const reenqueueAfterDispatchError = await system.run(
      Effect.flip(
        system.engine.dispatch({
          ...freshEnqueueCmd,
          commandId: CommandId.make("cmd-fu-id-reenqueue-after-dispatch"),
        }),
      ),
    );
    expect(reenqueueAfterDispatchError._tag).toBe("OrchestrationCommandInvariantError");
    expect(reenqueueAfterDispatchError.message).toContain("already exists");
  });

  it("refuses to restore a chat, alone or with its group, once its permanent delete is reserved", async () => {
    const system = await createOrchestrationSystem();
    const createdAt = "2026-01-01T00:00:00.000Z";
    const createThread = (id: string, groupId?: ThreadGroupId) =>
      system.engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`cmd-reserve-create-${id}`),
        threadId: ThreadId.make(id),
        projectId: null,
        title: id,
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.3-codex" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        ...(groupId ? { groupId } : {}),
        createdAt,
      });
    const restore = (id: string, tag: string) =>
      system.run(
        Effect.exit(
          system.engine.dispatch({
            type: "thread.restore",
            commandId: CommandId.make(`cmd-reserve-restore-${tag}`),
            threadId: ThreadId.make(id),
          }),
        ),
      );
    const deletedAt = async (id: string) =>
      (
        await system.run(
          system.sql<{ readonly deletedAt: IsoDateTime | null }>`
            SELECT deleted_at AS "deletedAt" FROM projection_threads WHERE thread_id = ${id}
          `,
        )
      )[0]?.deletedAt;
    const groupId = ThreadGroupId.make("group-reserve");

    await system.run(createThread("owner"));
    await system.run(
      system.engine.dispatch({
        type: "thread.group.create",
        commandId: CommandId.make("cmd-reserve-group"),
        groupId,
        ownerThreadId: ThreadId.make("owner"),
        title: "Workers",
        provenance: {
          creationPath: "mcp-launch",
          attribution: "launch-claim",
          launchThreadId: ThreadId.make("owner"),
          recordedAt: createdAt,
        },
        createdAt,
      }),
    );
    await system.run(createThread("worker-a", groupId));
    await system.run(createThread("worker-b", groupId));
    await system.run(
      system.engine.dispatch({
        type: "thread.group.delete",
        commandId: CommandId.make("cmd-reserve-group-delete"),
        groupId,
      }),
    );
    const expectedDeletedAt = (await deletedAt("worker-a"))!;
    expect(expectedDeletedAt).toBeTruthy();

    // Even a matching timestamp cannot substitute for the exact Trash
    // command. Both barriers must refuse before touching the thread.
    const staleGroup = {
      threadId: ThreadId.make("worker-a"),
      expectedDeletedAt,
      expectedDeletionId: CommandId.make("different-group-deletion"),
    };
    for (const barrier of [
      system.engine.reserveThreadForHardDelete!,
      system.engine.retireThreadForHardDelete,
    ]) {
      const error = await system.run(Effect.flip(barrier(staleGroup)));
      expect(error.detail).toBe("hard-delete-expectation-mismatch");
    }

    // A stale expectation reserves nothing.
    const stale = await system.run(
      Effect.exit(
        system.engine.reserveThreadForHardDelete!({
          threadId: ThreadId.make("worker-a"),
          expectedDeletedAt: IsoDateTime.make("2025-01-01T00:00:00.000Z"),
        }),
      ),
    );
    expect(stale._tag).toBe("Failure");

    await system.run(
      system.engine.reserveThreadForHardDelete!({
        threadId: ThreadId.make("worker-a"),
        expectedDeletedAt,
      }),
    );
    expect((await restore("worker-a", "alone"))._tag).toBe("Failure");
    const groupRestore = (tag: string) =>
      system.run(
        Effect.exit(
          system.engine.dispatch({
            type: "thread.group.restore",
            commandId: CommandId.make(`cmd-reserve-group-restore-${tag}`),
            groupId,
          }),
        ),
      );
    expect((await groupRestore("reserved"))._tag).toBe("Failure");
    expect(await deletedAt("worker-a")).toBe(expectedDeletedAt);
    expect(await deletedAt("worker-b")).toBe(expectedDeletedAt);

    // Finishing the delete frees the rest of the group.
    await system.run(
      system.engine.retireThreadForHardDelete({
        threadId: ThreadId.make("worker-a"),
        expectedDeletedAt,
      }),
    );
    await system.run(system.engine.purgeHardDeletedThread({ threadId: ThreadId.make("worker-a") }));
    expect((await groupRestore("after"))._tag).toBe("Success");
    expect(await deletedAt("worker-b")).toBeNull();
    expect(await deletedAt("worker-a")).toBeUndefined();
  });

  it("refuses expectedDeletedAt hard delete when a restore lands before retirement, refuses stale re-delete expectations, and allows unconditional active deletes", async () => {
    const system = await createOrchestrationSystem();
    const projectId = asProjectId("project-trash-race");
    const restoredThreadId = ThreadId.make("thread-trash-restored");
    const redeletedThreadId = ThreadId.make("thread-trash-redeleted");
    const activeThreadId = ThreadId.make("thread-active-unconditional");
    const instanceId = ProviderInstanceId.make("codex");

    await system.run(
      system.engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-trash-project-create"),
        projectId,
        title: "Trash Race Project",
        workspaceRoot: "/tmp/trash-race",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );

    const createThreadWithMessage = async (threadId: ThreadId, tag: string) => {
      await system.run(
        system.engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`cmd-create-${tag}`),
          threadId,
          projectId,
          title: `Chat ${tag}`,
          modelSelection: { instanceId, model: "gpt-5.3-codex" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdAt: "2026-01-01T00:00:01.000Z",
        }),
      );
      await system.run(
        system.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(`cmd-msg-${tag}`),
          threadId,
          message: {
            messageId: asMessageId(`msg-${tag}`),
            role: "user",
            text: `Keep me ${tag}`,
            attachments: [],
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          createdAt: "2026-01-01T00:00:02.000Z",
        }),
      );
    };

    // Case 1: Delete -> restore lands ahead of retireThreadForHardDelete -> chat & messages survive.
    await createThreadWithMessage(restoredThreadId, "restored");
    await system.run(
      system.engine.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("cmd-delete-restored"),
        threadId: restoredThreadId,
      }),
    );
    const [deletedRow1] = await system.run(
      system.sql<{ readonly deletedAt: string | null }>`
        SELECT deleted_at AS "deletedAt" FROM projection_threads WHERE thread_id = ${restoredThreadId}
      `,
    );
    expect(deletedRow1?.deletedAt).toBeTruthy();

    await system.run(
      system.engine.dispatch({
        type: "thread.restore",
        commandId: CommandId.make("cmd-restore-before-retire"),
        threadId: restoredThreadId,
      }),
    );

    const restoredExit = await system.run(
      Effect.exit(
        system.engine.retireThreadForHardDelete({
          threadId: restoredThreadId,
          expectedDeletedAt: IsoDateTime.make(deletedRow1!.deletedAt!),
        }),
      ),
    );
    expect(restoredExit._tag).toBe("Failure");
    const [survivingRow] = await system.run(
      system.sql<{ readonly deletedAt: string | null }>`
        SELECT deleted_at AS "deletedAt" FROM projection_threads WHERE thread_id = ${restoredThreadId}
      `,
    );
    expect(survivingRow).toEqual({ deletedAt: null });
    const survivingMessages = await system.run(
      system.sql<{ readonly text: string }>`
        SELECT text FROM projection_thread_messages WHERE thread_id = ${restoredThreadId}
      `,
    );
    expect(survivingMessages).toEqual([{ text: "Keep me restored" }]);
    const tombstonesAfterRestore = await system.run(
      system.sql`SELECT 1 FROM hard_deleted_threads WHERE thread_id = ${restoredThreadId}`,
    );
    expect(tombstonesAfterRestore).toHaveLength(0);

    // Case 2: Delete -> restore -> delete again; old expectation is refused, current succeeds.
    await createThreadWithMessage(redeletedThreadId, "redeleted");
    await system.run(
      system.engine.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("cmd-delete-redeleted-1"),
        threadId: redeletedThreadId,
      }),
    );
    const staleDeletedAt = "2026-01-01T00:00:05.000Z";
    await system.run(
      system.sql`UPDATE projection_threads SET deleted_at = ${staleDeletedAt} WHERE thread_id = ${redeletedThreadId}`,
    );
    await system.run(
      system.engine.dispatch({
        type: "thread.restore",
        commandId: CommandId.make("cmd-restore-redeleted"),
        threadId: redeletedThreadId,
      }),
    );
    await system.run(
      system.engine.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("cmd-delete-redeleted-2"),
        threadId: redeletedThreadId,
      }),
    );
    const [deletedRow2] = await system.run(
      system.sql<{ readonly deletedAt: string | null }>`
        SELECT deleted_at AS "deletedAt" FROM projection_threads WHERE thread_id = ${redeletedThreadId}
      `,
    );
    expect(deletedRow2?.deletedAt).toBeTruthy();
    expect(deletedRow2?.deletedAt).not.toBe(staleDeletedAt);

    const staleExpectationExit = await system.run(
      Effect.exit(
        system.engine.retireThreadForHardDelete({
          threadId: redeletedThreadId,
          expectedDeletedAt: IsoDateTime.make(staleDeletedAt),
        }),
      ),
    );
    expect(staleExpectationExit._tag).toBe("Failure");
    const survivingRedeletedMessages = await system.run(
      system.sql<{ readonly text: string }>`
        SELECT text FROM projection_thread_messages WHERE thread_id = ${redeletedThreadId}
      `,
    );
    expect(survivingRedeletedMessages).toEqual([{ text: "Keep me redeleted" }]);

    await system.run(
      system.engine.retireThreadForHardDelete({
        threadId: redeletedThreadId,
        expectedDeletedAt: IsoDateTime.make(deletedRow2!.deletedAt!),
      }),
    );
    const currentExpectationResult = await system.run(
      system.engine.purgeHardDeletedThread({ threadId: redeletedThreadId }),
    );
    expect(currentExpectationResult).toEqual({ deleted: true });

    // Case 3: No expectation still permanently deletes an active non-Trash chat.
    await createThreadWithMessage(activeThreadId, "active");
    await system.run(system.engine.retireThreadForHardDelete({ threadId: activeThreadId }));
    const activeDeleteResult = await system.run(
      system.engine.purgeHardDeletedThread({ threadId: activeThreadId }),
    );
    expect(activeDeleteResult).toEqual({ deleted: true });
    const activeRows = await system.run(
      system.sql`SELECT 1 FROM projection_threads WHERE thread_id = ${activeThreadId}`,
    );
    expect(activeRows).toHaveLength(0);
  });
});

const serializeTestRows = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
describe("AstreaAI native-only storage", () => {
  it("hydrates the live, queued, and cold view without putting any body into Cafe SQL or daemon receipts", async () => {
    const system = await createOrchestrationSystem();
    const { sql, engine, snapshotQuery } = system;
    const threadId = ThreadId.make("fixture-private");
    const marker = "synthetic-body-62d8e3";
    const createdAt = now();
    try {
      await system.run(
        Effect.scoped(
          Effect.gen(function* () {
            const control = yield* registerPrivateFixture(sql);
            const { instanceId, contentScope } = control;
            const modelSelection = { instanceId, model: "auto" };
            const draft = { instanceId, contentScope, threadId, slot: "draft" as const };
            yield* astreaDraft(sql, {
              ...draft,
              action: "save",
              revision: 0,
              draft: { prompt: marker + "-draft", attachments: [] },
            });
            yield* engine.dispatch({
              type: "thread.create",
              commandId: CommandId.make("private-create"),
              threadId,
              title: marker + "-title",
              description: marker + "-description",
              projectId: null,
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdAt,
            });
            yield* engine.dispatch({
              type: "thread.turn.start",
              commandId: CommandId.make("private-send"),
              threadId,
              message: {
                messageId: MessageId.make("private-id"),
                role: "user",
                text: marker + "-prompt",
                attachments: [],
              },
              modelSelection,
              titleSeed: marker + "-title",
              runtimeMode: "full-access",
              interactionMode: "default",
              createdAt,
            });
            yield* engine.dispatch({
              type: "thread.activity.append",
              commandId: CommandId.make("private-activity"),
              threadId,
              activity: {
                id: EventId.make("private-act"),
                tone: "info",
                kind: "tool.started",
                summary: marker + "-tool",
                payload: { description: marker + "-tool-data" },
                turnId: null,
                createdAt,
              },
              createdAt,
            });
            yield* engine.dispatch({
              type: "thread.follow-up.enqueue",
              commandId: CommandId.make("private-enqueue"),
              threadId,
              itemId: FollowUpQueueItemId.make("private-queue"),
              promptText: marker + "-queue",
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              attachments: [],
              createdAt,
            });
            const ledger = yield* makeProviderDaemonCommandLedger().pipe(
              Effect.provideService(SqlClient.SqlClient, sql),
            );
            const request = {
              method: "sendTurn" as const,
              commandId: "private-transport",
              payload: { threadId, input: marker + "-ledger", attachments: [] },
            };
            const answer = { ok: true as const, value: { result: marker + "-ledger-response" } };
            expect(yield* ledger.runOnce(request, Effect.succeed(answer))).toEqual(answer);
            expect((yield* ledger.runOnce(request, Effect.die("duplicate submission"))).ok).toBe(
              false,
            );
            const journal = yield* makePersistentProviderDaemonEventJournal().pipe(
              Effect.provideService(SqlClient.SqlClient, sql),
            );
            const record = yield* journal.publish({
              provider: ProviderDriverKind.make("axiom"),
              providerInstanceId: instanceId,
              threadId,
              type: "runtime.warning",
              eventId: EventId.make("private-journal"),
              payload: { message: marker + "-journal" },
              createdAt,
            });
            expect(yield* journal.replayAfter(0)).toEqual([record]);
            const detail = Option.getOrThrow(yield* snapshotQuery.getThreadDetailById(threadId));
            expect(detail.title).toBe(marker + "-title");
            expect(detail.description).toBe(marker + "-description");
            expect(detail.messages[0]?.text).toBe(marker + "-prompt");
            expect(detail.activities[0]?.payload).toEqual({ description: marker + "-tool-data" });
            expect(detail.queuedFollowUps?.[0]?.promptText).toBe(marker + "-queue");
            const itemId = FollowUpQueueItemId.make("private-queue");
            yield* engine.dispatch({
              type: "thread.follow-up.block",
              commandId: CommandId.make("private-block"),
              threadId,
              itemId,
              expectedRevision: 1,
              blockedCode: "provider-unavailable",
              blockedReason: marker + "-block",
              updatedAt: now(),
            });
            const blocked = Option.getOrThrow(yield* snapshotQuery.getThreadDetailById(threadId));
            expect(blocked.queuedFollowUps?.[0]).toMatchObject({
              revision: 2,
              promptText: marker + "-queue",
              blockedReason: marker + "-block",
            });
            yield* engine.dispatch({
              type: "thread.follow-up.resume",
              commandId: CommandId.make("private-resume"),
              threadId,
              itemId,
              resumedAt: now(),
            });
            const resumed = Option.getOrThrow(yield* snapshotQuery.getThreadDetailById(threadId));
            expect(resumed.queuedFollowUps?.[0]).toMatchObject({
              revision: 2,
              promptText: marker + "-queue",
              blockedReason: null,
            });
            const draftLoad = yield* astreaDraft(sql, { ...draft, action: "load" });
            expect(draftLoad.draft?.prompt).toBe(marker + "-draft");
            const replay = yield* Stream.runCollect(engine.readEvents(0));
            expect(serializeTestRows(replay)).toContain(marker + "-prompt");
            expect(
              serializeTestRows([
                yield* sql`SELECT * FROM orchestration_events`,
                yield* sql`SELECT * FROM projection_threads`,
                yield* sql`SELECT * FROM projection_thread_metadata`,
                yield* sql`SELECT * FROM projection_thread_activities`,
                yield* sql`SELECT * FROM projection_thread_messages`,
                yield* sql`SELECT * FROM projection_thread_follow_ups`,
                yield* sql`SELECT * FROM provider_daemon_commands`,
                yield* sql`SELECT * FROM provider_daemon_events`,
                yield* sql`SELECT * FROM astrea_content_references`,
                yield* sql`SELECT * FROM astrea_content_owners`,
              ]),
            ).not.toContain(marker);
            expect(
              yield* Effect.isFailure(
                engine.dispatch({
                  type: "thread.meta.update",
                  commandId: CommandId.make("private-switch"),
                  threadId,
                  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "other" },
                }),
              ),
            ).toBe(true);
            control.locked = true;
            expect(yield* Effect.isFailure(snapshotQuery.getThreadDetailById(threadId))).toBe(true);
            expect(serializeTestRows(yield* journal.replayAfter(0))).not.toContain(marker);
            expect(
              yield* Effect.isFailure(
                engine.dispatch({
                  type: "thread.meta.update",
                  commandId: CommandId.make("private-locked"),
                  threadId,
                  title: marker + "-locked",
                }),
              ),
            ).toBe(true);
            control.locked = false;
            expect(yield* journal.replayAfter(0)).toEqual([record]);
          }),
        ),
      );
    } finally {
      await system.dispose();
    }
  });

  it("requires an exact legacy preview and verifies encrypted readback before atomically replacing local bodies", async () => {
    const system = await createOrchestrationSystem();
    const { sql, engine, snapshotQuery } = system;
    const threadId = ThreadId.make("fixture-legacy");
    const createdAt = now();
    const title = "synthetic-legacy-title-831";
    const text = "synthetic-legacy-question-832";
    try {
      await system.run(
        Effect.scoped(
          Effect.gen(function* () {
            const control = yield* registerPrivateFixture(sql);
            const { instanceId, accountKey, contentScope } = control;
            const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "auto" };
            yield* engine.dispatch({
              type: "thread.create",
              commandId: CommandId.make("before-create"),
              threadId,
              title,
              projectId: null,
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdAt,
            });
            yield* engine.dispatch({
              type: "thread.turn.start",
              commandId: CommandId.make("before-turn"),
              threadId,
              message: {
                messageId: MessageId.make("before-id"),
                role: "user",
                text,
                attachments: [],
              },
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              createdAt,
            });
            // Model a pre-upgrade database, including its original ownership receipt.
            yield* sql`UPDATE projection_threads SET model_selection_json=json_set(model_selection_json,'$.instanceId','axiom') WHERE thread_id=${threadId}`;
            yield* sql`UPDATE orchestration_events SET payload_json=json_set(payload_json,'$.modelSelection.instanceId','axiom')
          WHERE stream_id=${threadId} AND json_type(payload_json,'$.modelSelection')='object'`;
            const history = yield* makeNativeHistory({
              driver: "axiom",
              instanceId,
              scope: Effect.succeed("test-scope"),
              remove: () => Effect.die("migration must not delete provider history"),
            }).pipe(Effect.provideService(SqlClient.SqlClient, sql));
            yield* history.record({
              threadId,
              account: accountKey,
              nativeId: "00000000-0000-4000-8000-000000000030",
              created: true,
              cwd: "/fixture",
            });
            const migrate = makeAstreaMigration();
            const common = { threadId, instanceId, contentScope };
            expect(
              (yield* migrate(sql, { ...common, action: "preview" }, "", history, Effect.void))
                .state,
            ).toBe("blocked");
            yield* sql`UPDATE projection_thread_sessions SET status='stopped' WHERE thread_id=${threadId}`;
            // An old attachment might only exist in a projection. Never
            // discard a body that cannot be recovered from the event log.
            yield* sql`UPDATE projection_thread_messages SET attachments_json='[{}]' WHERE thread_id=${threadId}`;
            expect(
              (yield* migrate(sql, { ...common, action: "preview" }, "", history, Effect.void))
                .state,
            ).toBe("blocked");
            yield* sql`UPDATE projection_thread_messages SET attachments_json=NULL WHERE thread_id=${threadId}`;
            const preview = yield* migrate(
              sql,
              { ...common, action: "preview" },
              "",
              history,
              Effect.void,
            );
            expect(preview.state).toBe("ready");
            const input = {
              ...common,
              action: "migrate" as const,
              confirmation: preview.confirmation,
            };
            expect(
              yield* Effect.isFailure(
                migrate(sql, { ...input, confirmation: "forged" }, "", history, Effect.void),
              ),
            ).toBe(true);
            expect(control.values.size).toBe(0);
            control.corruptRead = true;
            expect(yield* Effect.isFailure(migrate(sql, input, "", history, Effect.void))).toBe(
              true,
            );
            expect((yield* sql`SELECT text FROM projection_thread_messages`)[0]?.text).toBe(text);
            control.corruptRead = false;
            control.values.clear();
            expect((yield* migrate(sql, input, "", history, Effect.void)).state).toBe("migrated");
            expect((yield* sql`SELECT text FROM projection_thread_messages`)[0]?.text).toBe("");
            expect(
              serializeTestRows(yield* sql`SELECT payload_json FROM orchestration_events`),
            ).not.toContain("synthetic-legacy");
            const detail = Option.getOrThrow(yield* snapshotQuery.getThreadDetailById(threadId));
            expect(detail.messages[0]?.text).toBe(text);
            expect(detail.title).toBe(title);
            expect((yield* migrate(sql, input, "", history, Effect.void)).state).toBe("native");
            const journal = yield* makePersistentProviderDaemonEventJournal().pipe(
              Effect.provideService(SqlClient.SqlClient, sql),
            );
            const warning = yield* journal.publish({
              provider: ProviderDriverKind.make("axiom"),
              providerInstanceId: instanceId,
              threadId,
              type: "runtime.warning",
              eventId: EventId.make("post-migration"),
              payload: { message: text },
              createdAt,
            });
            expect(yield* journal.replayAfter(0)).toEqual([warning]);
            const storage = yield* ownAstreaThread(sql, threadId, instanceId, contentScope);
            const attachment = yield* storeAstreaAttachment(sql, threadId, storage, {
              type: "file",
              name: "legacy.txt",
              mimeType: "text/plain",
              bytes: Buffer.from(text),
              provisional: false,
            });
            const readAttachment = readAstreaAttachment(sql, attachment.id, threadId);
            expect((yield* readAttachment).bytes.toString()).toBe(text);
            expect(serializeTestRows(yield* Stream.runCollect(engine.readEvents(0)))).toContain(
              text,
            );
            control.nativeRemoved = true;
            expect(yield* Effect.isFailure(readAttachment)).toBe(true);
            expect(
              yield* Effect.isFailure(ownAstreaThread(sql, threadId, instanceId, contentScope)),
            ).toBe(true);
            expect(serializeTestRows(yield* Stream.runCollect(engine.readEvents(0)))).not.toContain(
              text,
            );
            expect(serializeTestRows(yield* journal.replayAfter(0))).not.toContain(text);
            expect(yield* Effect.isFailure(snapshotQuery.getThreadDetailById(threadId))).toBe(true);
            const locked = Option.getOrThrow(
              yield* snapshotQuery.getThreadDetailSnapshotById(threadId),
            );
            expect(locked.thread.title).toBe("AstreaAI");
            expect(locked.thread.messages[0]?.text).toBe("");
          }),
        ),
      );
    } finally {
      await system.dispose();
    }
  });
});
