import {
  ClientOrchestrationCommand,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EventId,
  FollowUpQueueItemId,
  MAX_LIVE_THREAD_GROUPS_PER_OWNER,
  MAX_SERVER_FOLLOW_UPS_PER_THREAD,
  MessageId,
  OrchestrationCommand,
  OrchestrationEvent,
  type OrchestrationQueuedFollowUp,
  type OrchestrationReadModel,
  type OrchestrationSession,
  type OrchestrationThread,
  ProjectId,
  ProviderInstanceId,
  ProviderSendTurnInput,
  SubagentRuntimeId,
  ThreadGroupId,
  ThreadId,
  ThreadTurnStartCommand,
  ThreadTurnStartRequestedPayload,
  TurnId,
} from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";

import { decideOrchestrationCommand } from "./decider.ts";
import { createEmptyReadModel, projectEvent } from "./projector.ts";
import { sessionLifecycleSnapshot, SESSION_LIFECYCLE_SUPERSEDED } from "./sessionLifecycle.ts";

const now = "2026-09-23T10:43:00.000Z";
const threadId = ThreadId.make("root-replacement-thread");
const oldRoot = TurnId.make("completed-root");
const newRoot = TurnId.make("replacement-root");
const instanceId = ProviderInstanceId.make("codex");
const decodeClientCommand = Schema.decodeUnknownSync(ClientOrchestrationCommand);

function makeThread(): OrchestrationThread {
  return {
    id: threadId,
    projectId: ProjectId.make("root-replacement-project"),
    title: "Root replacement",
    modelSelection: { instanceId, model: "gpt-6-astra" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    latestTurn: {
      turnId: oldRoot,
      state: "running",
      requestedAt: now,
      startedAt: now,
      completedAt: null,
      assistantMessageId: null,
    },
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    deletedAt: null,
    messages: [],
    proposedPlans: [],
    activities: [],
    checkpoints: [],
    session: {
      threadId,
      status: "running",
      providerName: "codex",
      providerInstanceId: instanceId,
      runtimeMode: "full-access",
      activeTurnId: oldRoot,
      lastError: null,
      updatedAt: now,
    },
  };
}

function makeCommand(): Extract<OrchestrationCommand, { type: "thread.session.set" }> {
  return {
    type: "thread.session.set",
    commandId: CommandId.make("server:root-replacement"),
    threadId,
    session: { ...makeThread().session!, activeTurnId: newRoot },
    codexRootReplacement: {
      expectedTurnId: oldRoot,
      providerInstanceId: instanceId,
      messageId: MessageId.make("saved-steer"),
      intentSequence: 10,
    },
    createdAt: now,
  };
}

function decide(
  thread = makeThread(),
  command = makeCommand(),
  codexRootReplacementVerified = true,
) {
  const readModel: OrchestrationReadModel = {
    snapshotSequence: 10,
    projects: [],
    threads: [thread],
    updatedAt: now,
  };
  return decideOrchestrationCommand({ command, readModel, codexRootReplacementVerified });
}

describe("Codex completed-root replacement admission", () => {
  it("admits the exact authorized replacement without persisting its admission guard", async () => {
    const event = await Effect.runPromise(decide());
    expect(event).toMatchObject({
      type: "thread.session-set",
      payload: { threadId, session: { activeTurnId: newRoot } },
    });
    expect(event).not.toHaveProperty("payload.codexRootReplacement");
  });

  it("fails closed without the engine's durable barrier verification", async () => {
    expect(
      await Effect.runPromise(Effect.exit(decide(makeThread(), makeCommand(), false))),
    ).toMatchObject({ _tag: "Failure" });
  });

  it.each([
    ["archived", (thread: OrchestrationThread) => ({ ...thread, archivedAt: now })],
    ["deleted", (thread: OrchestrationThread) => ({ ...thread, deletedAt: now })],
    ["missing session", (thread: OrchestrationThread) => ({ ...thread, session: null })],
    [
      "stopped",
      (thread: OrchestrationThread) => ({
        ...thread,
        session: { ...thread.session!, status: "stopped" as const, activeTurnId: null },
      }),
    ],
    [
      "newer root",
      (thread: OrchestrationThread) => ({
        ...thread,
        session: { ...thread.session!, activeTurnId: TurnId.make("newer-root") },
      }),
    ],
    [
      "newer latest turn",
      (thread: OrchestrationThread) => ({
        ...thread,
        latestTurn: { ...thread.latestTurn!, turnId: TurnId.make("newer-root") },
      }),
    ],
    [
      "changed provider",
      (thread: OrchestrationThread) => ({
        ...thread,
        session: { ...thread.session!, providerName: "claude" as const },
      }),
    ],
    [
      "changed instance",
      (thread: OrchestrationThread) => ({
        ...thread,
        session: { ...thread.session!, providerInstanceId: ProviderInstanceId.make("codex-other") },
      }),
    ],
  ] as const)("rejects %s even with matching timestamps", async (_label, mutate) => {
    expect(await Effect.runPromise(Effect.exit(decide(mutate(makeThread()))))).toMatchObject({
      _tag: "Failure",
    });
  });

  it.each([
    "client identity",
    "wrong thread",
    "wrong provider",
    "wrong instance",
    "same root",
    "no root",
  ] as const)("rejects an invalid replacement candidate: %s", async (variant) => {
    const command = makeCommand();
    const candidate = {
      ...command,
      ...(variant === "client identity" ? { commandId: CommandId.make("client-replacement") } : {}),
      session: {
        ...command.session,
        ...(variant === "wrong thread" ? { threadId: ThreadId.make("different-thread") } : {}),
        ...(variant === "wrong provider" ? { providerName: "claude" as const } : {}),
        ...(variant === "wrong instance"
          ? { providerInstanceId: ProviderInstanceId.make("different") }
          : {}),
        ...(variant === "same root" ? { activeTurnId: oldRoot } : {}),
        ...(variant === "no root" ? { activeTurnId: null } : {}),
      },
    };
    expect(await Effect.runPromise(Effect.exit(decide(makeThread(), candidate)))).toMatchObject({
      _tag: "Failure",
    });
  });

  it("does not expose session-set or replacement authority through the client command schema", () => {
    expect(() => decodeClientCommand(makeCommand())).toThrow();
  });
});

describe("Provider observation lifecycle admission", () => {
  function completionCommand() {
    const thread = makeThread();
    return {
      type: "thread.session.set" as const,
      commandId: CommandId.make("provider:observed-terminal"),
      threadId,
      expectedSessionLifecycle: sessionLifecycleSnapshot(thread.session),
      session: { ...thread.session!, status: "ready" as const, activeTurnId: null },
      // An authoritative provider completion may have an older clock than
      // Cafe's ACK. Equality of the observed state, not wall-clock order, owns
      // admission, so this legitimate terminal transition must remain valid.
      createdAt: "2026-09-23T10:42:59.000Z",
    };
  }

  it("accepts the unchanged lifecycle without persisting the server-only guard", async () => {
    const event = await Effect.runPromise(decide(makeThread(), completionCommand()));
    expect(event).toMatchObject({
      type: "thread.session-set",
      payload: { session: { status: "ready", activeTurnId: null } },
    });
    expect(event).not.toHaveProperty("payload.expectedSessionLifecycle");
    expect(() => decodeClientCommand(completionCommand())).toThrow();
  });

  it("allows the exact active turn to finish after a newer same-turn heartbeat", async () => {
    const thread = makeThread();
    const event = await Effect.runPromise(
      decide(
        {
          ...thread,
          session: { ...thread.session!, updatedAt: "2026-09-23T10:44:00.000Z" },
        },
        completionCommand(),
      ),
    );
    expect(event).toMatchObject({ payload: { session: { status: "ready", activeTurnId: null } } });
  });

  const absentRuntimeCases = [
    { fields: {} },
    { fields: { subagentRuntimeId: undefined } },
    { fields: { subagentRuntimeId: null } },
  ] as const;
  it.each(["running", "starting"] as const)(
    "admits %s lifecycle across omitted, undefined, and null legacy generation guards",
    async (status) => {
      const original = makeThread();
      const observed = {
        ...original.session!,
        status,
        providerName: "grok",
        providerInstanceId: ProviderInstanceId.make("grok"),
        activeTurnId: status === "running" ? oldRoot : null,
      };
      for (const current of absentRuntimeCases) {
        for (const expected of absentRuntimeCases) {
          // Deliberately construct the captured guard without calling the new
          // normalizer: real legacy/SQL observations can still omit this field.
          const expectedSessionLifecycle = {
            status: observed.status,
            activeTurnId: observed.activeTurnId,
            providerName: observed.providerName,
            providerInstanceId: observed.providerInstanceId,
            updatedAt: observed.updatedAt,
            ...expected.fields,
          };
          const event = await Effect.runPromise(
            decide(
              {
                ...original,
                session: {
                  ...observed,
                  ...current.fields,
                  // Exercise the concrete-turn comparison separately from the
                  // full tuple path used for a provisional Starting session.
                  ...(status === "running" ? { updatedAt: "2026-09-23T10:44:00.000Z" } : {}),
                },
              },
              {
                ...completionCommand(),
                expectedSessionLifecycle,
                session: { ...observed, status: "ready", activeTurnId: null },
              },
            ),
          );
          expect(event).toMatchObject({
            type: "thread.session-set",
            payload: { session: { providerName: "grok", status: "ready", activeTurnId: null } },
          });
          expect(event).not.toHaveProperty("payload.expectedSessionLifecycle");
        }
      }
    },
  );

  it.each([
    ["omitted", {}],
    ["explicitly absent", { subagentRuntimeId: null }],
    ["replacement", { subagentRuntimeId: "00000000-0000-4000-8000-000000000002" }],
  ] as const)(
    "rejects an exact-generation observation when current evidence is %s",
    async (_name, fields) => {
      const original = makeThread();
      const result = await Effect.runPromise(
        Effect.exit(
          decide(
            { ...original, session: { ...original.session!, ...fields } },
            {
              ...completionCommand(),
              expectedSessionLifecycle: sessionLifecycleSnapshot({
                ...original.session!,
                subagentRuntimeId: "00000000-0000-4000-8000-000000000001",
              }),
            },
          ),
        ),
      );
      expect(result).toMatchObject({ _tag: "Failure" });
      expect(JSON.stringify(result)).toContain(SESSION_LIFECYCLE_SUPERSEDED);
    },
  );

  it("keeps an explicitly absent session guard distinct from a session with no generation", async () => {
    const result = await Effect.runPromise(
      Effect.exit(decide(makeThread(), { ...completionCommand(), expectedSessionLifecycle: null })),
    );
    expect(result).toMatchObject({ _tag: "Failure" });
    expect(JSON.stringify(result)).toContain(SESSION_LIFECYCLE_SUPERSEDED);
  });

  it("fences positive native admission separately from ordinary turn ACK races", async () => {
    const original = makeThread();
    const runtimeId = "00000000-0000-4000-8000-000000000001";
    const command = {
      ...completionCommand(),
      expectedSessionLifecycle: undefined,
      expectedSubagentRuntimeId: null,
    };
    const result = await Effect.runPromise(
      Effect.exit(
        decide(
          {
            ...original,
            session: {
              ...original.session!,
              subagentRuntimeId: runtimeId,
            },
          },
          command,
        ),
      ),
    );
    expect(result).toMatchObject({ _tag: "Failure" });
    expect(JSON.stringify(result)).toContain(SESSION_LIFECYCLE_SUPERSEDED);
  });

  it.each([
    ["accepted newer turn", { activeTurnId: newRoot }],
    ["Stop", { status: "interrupted" as const, activeTurnId: null }],
    ["new start intent", { status: "starting" as const, activeTurnId: null }],
    ["changed runtime", { providerInstanceId: ProviderInstanceId.make("another-instance") }],
    ["changed driver", { providerName: "claude" }],
    ["changed native context", { subagentRuntimeId: "00000000-0000-4000-8000-000000000001" }],
  ])("rejects an observation superseded by %s", async (_label, change) => {
    const original = makeThread();
    const result = await Effect.runPromise(
      Effect.exit(
        decide({ ...original, session: { ...original.session!, ...change } }, completionCommand()),
      ),
    );
    expect(result).toMatchObject({ _tag: "Failure" });
    expect(JSON.stringify(result)).toContain(SESSION_LIFECYCLE_SUPERSEDED);
  });
});

describe("Thread delete and group restore invariants", () => {
  async function applySequence(
    initial: OrchestrationReadModel,
    commands: ReadonlyArray<OrchestrationCommand>,
  ): Promise<OrchestrationReadModel> {
    let model = initial;
    for (const command of commands) {
      const decided = await Effect.runPromise(
        decideOrchestrationCommand({ command, readModel: model }),
      );
      const events = Array.isArray(decided) ? decided : [decided];
      for (const planned of events) {
        const event = Schema.decodeUnknownSync(OrchestrationEvent)({
          ...planned,
          sequence: model.snapshotSequence + 1,
        });
        model = await Effect.runPromise(projectEvent(model, event));
      }
    }
    return model;
  }

  function makeOwnerModel() {
    const ownerId = ThreadId.make("owner-thread");
    const memberId = ThreadId.make("member-thread");
    const projectId = ProjectId.make("invariant-project");
    return {
      ownerId,
      memberId,
      model: {
        ...createEmptyReadModel(now),
        projects: [
          {
            id: projectId,
            title: "Invariant Project",
            workspaceRoot: "/tmp/invariant-project",
            defaultModelSelection: null,
            scripts: [],
            createdAt: now,
            updatedAt: now,
            deletedAt: null,
          },
        ],
        threads: [
          {
            ...makeThread(),
            id: ownerId,
            projectId,
            title: "Owner",
            latestTurn: null,
            session: null,
          },
        ],
      } satisfies OrchestrationReadModel,
    };
  }

  it("rejects duplicate thread.delete on an already-deleted thread without minting a new deletionId", async () => {
    const { ownerId, model } = makeOwnerModel();
    const firstDeleteCmd = CommandId.make("cmd-delete-first");
    const deleted = await applySequence(model, [
      { type: "thread.delete", commandId: firstDeleteCmd, threadId: ownerId },
    ]);
    expect(deleted.threads[0]?.deletedAt).not.toBeNull();
    expect(deleted.threads[0]?.deletionId).toBe(firstDeleteCmd);

    await expect(
      Effect.runPromise(
        decideOrchestrationCommand({
          command: {
            type: "thread.delete",
            commandId: CommandId.make("cmd-delete-second"),
            threadId: ownerId,
          },
          readModel: deleted,
        }),
      ),
    ).rejects.toThrow("already in the Recycle Bin");
  });

  it("enforces case-insensitive group title uniqueness and live group limit on thread.group.restore and thread.restore", async () => {
    const { ownerId, memberId, model: initial } = makeOwnerModel();
    const deletedGroupId = ThreadGroupId.make("deleted-group");
    const provenance = {
      creationPath: "mcp-launch" as const,
      attribution: "launch-claim" as const,
      recordedAt: now,
    };

    const withDeletedGroup = await applySequence(initial, [
      {
        type: "thread.group.create",
        commandId: CommandId.make("cmd-create-group"),
        groupId: deletedGroupId,
        ownerThreadId: ownerId,
        title: "Wave",
        provenance,
        createdAt: now,
      },
      {
        type: "thread.create",
        commandId: CommandId.make("cmd-create-member"),
        threadId: memberId,
        projectId: ProjectId.make("invariant-project"),
        groupId: deletedGroupId,
        title: "Member",
        modelSelection: { instanceId, model: "gpt-6-astra" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdAt: now,
      },
      {
        type: "thread.group.delete",
        commandId: CommandId.make("cmd-delete-group"),
        groupId: deletedGroupId,
      },
    ]);

    // 1. Case-insensitive title collision blocks both thread.group.restore and thread.restore.
    const withTitleConflict = await applySequence(withDeletedGroup, [
      {
        type: "thread.group.create",
        commandId: CommandId.make("cmd-create-colliding-group"),
        groupId: ThreadGroupId.make("colliding-group"),
        ownerThreadId: ownerId,
        title: "  wave ",
        provenance,
        createdAt: now,
      },
    ]);
    await expect(
      Effect.runPromise(
        decideOrchestrationCommand({
          command: {
            type: "thread.group.restore",
            commandId: CommandId.make("cmd-restore-group-title-conflict"),
            groupId: deletedGroupId,
          },
          readModel: withTitleConflict,
        }),
      ),
    ).rejects.toThrow("already has a group with that title");
    await expect(
      Effect.runPromise(
        decideOrchestrationCommand({
          command: {
            type: "thread.restore",
            commandId: CommandId.make("cmd-restore-member-title-conflict"),
            threadId: memberId,
          },
          readModel: withTitleConflict,
        }),
      ),
    ).rejects.toThrow("already has a group with that title");

    // 2. MAX_LIVE_THREAD_GROUPS_PER_OWNER blocks both thread.group.restore and thread.restore.
    const fillCommands: OrchestrationCommand[] = Array.from(
      { length: MAX_LIVE_THREAD_GROUPS_PER_OWNER },
      (_, index) => ({
        type: "thread.group.create" as const,
        commandId: CommandId.make(`cmd-fill-group-${index}`),
        groupId: ThreadGroupId.make(`fill-group-${index}`),
        ownerThreadId: ownerId,
        title: `Other ${index}`,
        provenance,
        createdAt: now,
      }),
    );
    const atLimit = await applySequence(withDeletedGroup, fillCommands);
    await expect(
      Effect.runPromise(
        decideOrchestrationCommand({
          command: {
            type: "thread.group.restore",
            commandId: CommandId.make("cmd-restore-group-limit"),
            groupId: deletedGroupId,
          },
          readModel: atLimit,
        }),
      ),
    ).rejects.toThrow(`at most ${MAX_LIVE_THREAD_GROUPS_PER_OWNER} live groups`);
    await expect(
      Effect.runPromise(
        decideOrchestrationCommand({
          command: {
            type: "thread.restore",
            commandId: CommandId.make("cmd-restore-member-limit"),
            threadId: memberId,
          },
          readModel: atLimit,
        }),
      ),
    ).rejects.toThrow(`at most ${MAX_LIVE_THREAD_GROUPS_PER_OWNER} live groups`);
  });

  describe("follow-up queue commands", () => {
    function expectSingleEvent<T extends OrchestrationEvent["type"]>(
      value: unknown,
      expectedType: T,
    ): Omit<Extract<OrchestrationEvent, { type: T }>, "sequence"> {
      expect(Array.isArray(value)).toBe(false);
      if (Array.isArray(value) || !value || typeof value !== "object" || !("type" in value)) {
        throw new Error(`expected ${expectedType}`);
      }
      if (value.type !== expectedType) {
        throw new Error(`expected ${expectedType}`);
      }
      return value as Omit<Extract<OrchestrationEvent, { type: T }>, "sequence">;
    }

    function makeQueuedItem(
      id: string,
      sortOrder: number,
      overrides: Partial<OrchestrationQueuedFollowUp> = {},
    ): OrchestrationQueuedFollowUp {
      return {
        id: FollowUpQueueItemId.make(id),
        sortOrder,
        revision: 1,
        promptText: `Prompt ${id}`,
        attachments: [],
        modelSelection: { instanceId, model: "gpt-6-astra" },
        runtimeMode: "full-access",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        queuedAt: now,
        updatedAt: now,
        blockedCode: null,
        blockedReason: null,
        ...overrides,
      };
    }

    it.each(["steer", "auto"] as const)(
      "preserves queued Muse model settings on %s",
      async (mode) => {
        const thread = makeThread();
        const account = ProviderInstanceId.make("muse");
        const modelSelection = {
          instanceId: account,
          model: "muse-ember-1.1",
          options: [{ id: "reasoningEffort", value: "high" }],
        };
        const sendNow = (selection: typeof modelSelection) =>
          Effect.runPromise(
            decideOrchestrationCommand({
              command: {
                type: "thread.follow-up.send-now",
                commandId: CommandId.make("send-now-muse"),
                threadId,
                itemId: FollowUpQueueItemId.make("muse-item"),
                expectedRevision: 1,
                mode,
                createdAt: now,
              },
              readModel: {
                ...createEmptyReadModel(now),
                snapshotSequence: 1,
                threads: [
                  {
                    ...thread,
                    modelSelection,
                    session: {
                      ...thread.session!,
                      providerName: "muse",
                      providerInstanceId: account,
                    },
                    queuedFollowUps: [
                      makeQueuedItem("muse-item", 0, { modelSelection: selection }),
                    ],
                  },
                ],
              },
            }),
          );
        await expect(
          sendNow({ ...modelSelection, options: [{ id: "reasoningEffort", value: "low" }] }),
        ).rejects.toThrow("different model settings");
        const sent = await sendNow(modelSelection);
        expect(Array.isArray(sent) && sent[2]?.type).toBe("thread.turn-steer-requested");
      },
    );
    function idleReadModel(threadPatch: Partial<OrchestrationThread> = {}): OrchestrationReadModel {
      const base = makeThread();
      return {
        ...createEmptyReadModel(now),
        snapshotSequence: 1,
        threads: [
          {
            ...base,
            latestTurn: {
              turnId: oldRoot,
              state: "completed",
              requestedAt: now,
              startedAt: now,
              completedAt: now,
              assistantMessageId: null,
            },
            session: {
              ...base.session!,
              status: "ready",
              activeTurnId: null,
            },
            ...threadPatch,
          },
        ],
      };
    }

    it("enqueues items in ascending sortOrder and enforces retired workflow, duplicates, and max 64 limit", async () => {
      const existing = makeQueuedItem("item-0", 0);
      const readModel = idleReadModel({ queuedFollowUps: [existing] });

      const enqueued = await Effect.runPromise(
        decideOrchestrationCommand({
          command: {
            type: "thread.follow-up.enqueue",
            commandId: CommandId.make("cmd-enqueue-1"),
            threadId,
            itemId: FollowUpQueueItemId.make("item-1"),
            promptText: "Second follow-up",
            attachments: [],
            modelSelection: { instanceId, model: "gpt-6-astra" },
            runtimeMode: "full-access",
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            createdAt: now,
          },
          readModel,
        }),
      );
      const enqueuedEvent = expectSingleEvent(enqueued, "thread.follow-up-enqueued");
      expect(enqueuedEvent.payload.item.sortOrder).toBe(1);
      expect(enqueuedEvent.payload.item.revision).toBe(1);

      await expect(
        Effect.runPromise(
          decideOrchestrationCommand({
            command: {
              type: "thread.follow-up.enqueue",
              commandId: CommandId.make("cmd-enqueue-retired"),
              threadId,
              itemId: FollowUpQueueItemId.make("item-retired"),
              promptText: "Retired plan mode",
              attachments: [],
              modelSelection: { instanceId, model: "gpt-6-astra" },
              runtimeMode: "full-access",
              interactionMode: "plan" as never,
              createdAt: now,
            },
            readModel,
          }),
        ),
      ).rejects.toThrow("without a selectable workflow");

      await expect(
        Effect.runPromise(
          decideOrchestrationCommand({
            command: {
              type: "thread.follow-up.enqueue",
              commandId: CommandId.make("cmd-enqueue-dup"),
              threadId,
              itemId: existing.id,
              promptText: "Duplicate",
              attachments: [],
              modelSelection: { instanceId, model: "gpt-6-astra" },
              runtimeMode: "full-access",
              interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
              createdAt: now,
            },
            readModel,
          }),
        ),
      ).rejects.toThrow("already exists");

      const fullItems = Array.from({ length: MAX_SERVER_FOLLOW_UPS_PER_THREAD }, (_, index) =>
        makeQueuedItem(`full-${index}`, index),
      );
      await expect(
        Effect.runPromise(
          decideOrchestrationCommand({
            command: {
              type: "thread.follow-up.enqueue",
              commandId: CommandId.make("cmd-enqueue-limit"),
              threadId,
              itemId: FollowUpQueueItemId.make("over-limit"),
              promptText: "Too many",
              attachments: [],
              modelSelection: { instanceId, model: "gpt-6-astra" },
              runtimeMode: "full-access",
              interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
              createdAt: now,
            },
            readModel: idleReadModel({ queuedFollowUps: fullItems }),
          }),
        ),
      ).rejects.toThrow(`limit (${MAX_SERVER_FOLLOW_UPS_PER_THREAD}) reached`);

      const pausedEnqueue = await Effect.runPromise(
        decideOrchestrationCommand({
          command: {
            type: "thread.follow-up.enqueue",
            commandId: CommandId.make("cmd-enqueue-paused"),
            threadId,
            itemId: FollowUpQueueItemId.make("item-paused"),
            promptText: "Saved draft while paused",
            attachments: [],
            modelSelection: { instanceId, model: "gpt-6-astra" },
            runtimeMode: "full-access",
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            pauseQueue: true,
            createdAt: now,
          },
          readModel,
        }),
      );
      const pausedEvent = expectSingleEvent(pausedEnqueue, "thread.follow-up-enqueued");
      expect(pausedEvent.payload.pauseQueue).toBe(true);

      await expect(
        Effect.runPromise(
          decideOrchestrationCommand({
            command: {
              type: "thread.follow-up.enqueue",
              commandId: CommandId.make("cmd-enqueue-conflict"),
              threadId,
              itemId: FollowUpQueueItemId.make("item-conflict"),
              promptText: "Conflict",
              attachments: [],
              modelSelection: { instanceId, model: "gpt-6-astra" },
              runtimeMode: "full-access",
              interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
              pauseQueue: true,
              resumeQueue: true,
              createdAt: now,
            },
            readModel,
          }),
        ),
      ).rejects.toThrow("Cannot pause and resume");

      const standaloneRevert = await Effect.runPromise(
        decideOrchestrationCommand({
          command: {
            type: "thread.checkpoint.revert",
            commandId: CommandId.make("cmd-revert-standalone"),
            threadId,
            turnCount: 0,
            createdAt: now,
          },
          readModel: idleReadModel({ projectId: null }),
        }),
      );
      expectSingleEvent(standaloneRevert, "thread.checkpoint-revert-requested");
    });

    it("updates revision and clears blocks, rejects stale revision, and emits idempotent no-ops for remove/clear/resume", async () => {
      const blockedItem = makeQueuedItem("item-1", 0, {
        revision: 2,
        blockedCode: "provider-unavailable",
        blockedReason: "Provider disabled",
      });
      const pausedReadModel = idleReadModel({
        queuedFollowUps: [blockedItem],
        followUpQueuePaused: true,
      });

      const updated = await Effect.runPromise(
        decideOrchestrationCommand({
          command: {
            type: "thread.follow-up.update",
            commandId: CommandId.make("cmd-update-1"),
            threadId,
            itemId: blockedItem.id,
            expectedRevision: 2,
            promptText: "Edited prompt",
            attachments: [],
            modelSelection: { instanceId, model: "gpt-6-astra" },
            runtimeMode: "full-access",
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            updatedAt: now,
          },
          readModel: pausedReadModel,
        }),
      );
      const updatedEvent = expectSingleEvent(updated, "thread.follow-up-updated");
      expect(updatedEvent.payload.item.revision).toBe(3);
      expect(updatedEvent.payload.item.blockedCode).toBeNull();
      expect(updatedEvent.payload.item.blockedReason).toBeNull();

      await expect(
        Effect.runPromise(
          decideOrchestrationCommand({
            command: {
              type: "thread.follow-up.update",
              commandId: CommandId.make("cmd-update-stale"),
              threadId,
              itemId: blockedItem.id,
              expectedRevision: 1,
              promptText: "Stale edit",
              attachments: [],
              modelSelection: { instanceId, model: "gpt-6-astra" },
              runtimeMode: "full-access",
              interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
              updatedAt: now,
            },
            readModel: pausedReadModel,
          }),
        ),
      ).rejects.toThrow("modified concurrently");

      const blocked = await Effect.runPromise(
        decideOrchestrationCommand({
          command: {
            type: "thread.follow-up.block",
            commandId: CommandId.make("cmd-block-1"),
            threadId,
            itemId: blockedItem.id,
            expectedRevision: 2,
            blockedCode: "secrets-unavailable",
            blockedReason: "Missing secret",
            updatedAt: now,
          },
          readModel: pausedReadModel,
        }),
      );
      const blockedEvent = expectSingleEvent(blocked, "thread.follow-up-blocked");
      expect(blockedEvent.payload.revision).toBe(3);
      expect(blockedEvent.payload.blockedCode).toBe("secrets-unavailable");

      const resumed = await Effect.runPromise(
        decideOrchestrationCommand({
          command: {
            type: "thread.follow-up.resume",
            commandId: CommandId.make("cmd-resume-1"),
            threadId,
            resumedAt: now,
          },
          readModel: pausedReadModel,
        }),
      );
      expect(expectSingleEvent(resumed, "thread.follow-up-resumed").type).toBe(
        "thread.follow-up-resumed",
      );

      const unpausedClean = idleReadModel({ queuedFollowUps: [makeQueuedItem("clean", 0)] });
      expect(
        await Effect.runPromise(
          decideOrchestrationCommand({
            command: {
              type: "thread.follow-up.resume",
              commandId: CommandId.make("cmd-resume-noop"),
              threadId,
              resumedAt: now,
            },
            readModel: unpausedClean,
          }),
        ),
      ).toEqual([]);
      expect(
        await Effect.runPromise(
          decideOrchestrationCommand({
            command: {
              type: "thread.follow-up.remove",
              commandId: CommandId.make("cmd-remove-noop"),
              threadId,
              itemId: FollowUpQueueItemId.make("nonexistent"),
              removedAt: now,
            },
            readModel: unpausedClean,
          }),
        ),
      ).toEqual([]);
      expect(
        await Effect.runPromise(
          decideOrchestrationCommand({
            command: {
              type: "thread.follow-up.clear",
              commandId: CommandId.make("cmd-clear-noop"),
              threadId,
              clearedAt: now,
            },
            readModel: idleReadModel(),
          }),
        ),
      ).toEqual([]);
    });

    it("enforces writer-locked dispatch invariants and handles all send-now modes", async () => {
      const first = makeQueuedItem("item-1", 0);
      const second = makeQueuedItem("item-2", 1);
      const idleModel = idleReadModel({ queuedFollowUps: [first, second] });

      await expect(
        Effect.runPromise(
          decideOrchestrationCommand({
            command: {
              type: "thread.follow-up.dispatch",
              commandId: CommandId.make("server:dispatch-unverified"),
              threadId,
              itemId: first.id,
              expectedRevision: 1,
              expectedControlSequence: 0,
              createdAt: now,
            },
            readModel: idleModel,
            followUpQueueDispatchVerified: false,
          }),
        ),
      ).rejects.toThrow("writer-locked server verification");

      await expect(
        Effect.runPromise(
          decideOrchestrationCommand({
            command: {
              type: "thread.follow-up.dispatch",
              commandId: CommandId.make("client:non-server-prefix"),
              threadId,
              itemId: first.id,
              expectedRevision: 1,
              expectedControlSequence: 0,
              createdAt: now,
            },
            readModel: idleModel,
            followUpQueueDispatchVerified: true,
          }),
        ),
      ).rejects.toThrow("writer-locked server verification");

      const dispatched = await Effect.runPromise(
        decideOrchestrationCommand({
          command: {
            type: "thread.follow-up.dispatch",
            commandId: CommandId.make("server:dispatch-ok"),
            threadId,
            itemId: first.id,
            expectedRevision: 1,
            expectedControlSequence: 0,
            createdAt: now,
          },
          readModel: idleModel,
          followUpQueueDispatchVerified: true,
        }),
      );
      expect(Array.isArray(dispatched) && dispatched.map((event) => event.type)).toEqual([
        "thread.follow-up-dispatched",
        "thread.message-sent",
        "thread.turn-start-requested",
      ]);
      if (Array.isArray(dispatched) && dispatched[2]?.type === "thread.turn-start-requested") {
        expect(dispatched[2].payload.queuedFollowUp).toEqual({
          itemId: first.id,
          revision: 1,
        });
      }

      await expect(
        Effect.runPromise(
          decideOrchestrationCommand({
            command: {
              type: "thread.follow-up.dispatch",
              commandId: CommandId.make("server:dispatch-paused"),
              threadId,
              itemId: first.id,
              expectedRevision: 1,
              expectedControlSequence: 0,
              createdAt: now,
            },
            readModel: idleReadModel({ queuedFollowUps: [first], followUpQueuePaused: true }),
            followUpQueueDispatchVerified: true,
          }),
        ),
      ).rejects.toThrow("paused");

      // Running readModel from makeThread()
      const runningReadModel: OrchestrationReadModel = {
        ...createEmptyReadModel(now),
        snapshotSequence: 1,
        threads: [{ ...makeThread(), queuedFollowUps: [first, second] }],
      };

      const autoSteer = await Effect.runPromise(
        decideOrchestrationCommand({
          command: {
            type: "thread.follow-up.send-now",
            commandId: CommandId.make("cmd-send-now-auto-steer"),
            threadId,
            itemId: second.id,
            expectedRevision: 1,
            mode: "auto",
            createdAt: now,
          },
          readModel: runningReadModel,
        }),
      );
      expect(Array.isArray(autoSteer) && autoSteer.map((event) => event.type)).toEqual([
        "thread.follow-up-dispatched",
        "thread.message-sent",
        "thread.turn-steer-requested",
      ]);

      await expect(
        Effect.runPromise(
          decideOrchestrationCommand({
            command: {
              type: "thread.follow-up.send-now",
              commandId: CommandId.make("cmd-send-now-steer-idle"),
              threadId,
              itemId: first.id,
              mode: "steer",
              createdAt: now,
            },
            readModel: idleModel,
          }),
        ),
      ).rejects.toThrow("No steerable active turn");

      const interruptAndSend = await Effect.runPromise(
        decideOrchestrationCommand({
          command: {
            type: "thread.follow-up.send-now",
            commandId: CommandId.make("cmd-send-now-interrupt"),
            threadId,
            itemId: second.id,
            expectedRevision: 1,
            mode: "interrupt-and-send",
            createdAt: now,
          },
          readModel: runningReadModel,
        }),
      );
      expect(
        Array.isArray(interruptAndSend) && interruptAndSend.map((event) => event.type),
      ).toEqual(["thread.follow-up-updated", "thread.turn-interrupt-requested"]);
      if (Array.isArray(interruptAndSend)) {
        const updatedEvt = interruptAndSend[0];
        const interruptEvt = interruptAndSend[1];
        if (updatedEvt?.type === "thread.follow-up-updated") {
          expect(updatedEvt.payload.prioritize).toBe(true);
          expect(updatedEvt.payload.resumeQueue).toBe(true);
          expect(updatedEvt.payload.item.revision).toBe(2);
        }
        if (interruptEvt?.type === "thread.turn-interrupt-requested") {
          expect(interruptEvt.payload.preserveFollowUpQueue).toBe(true);
        }
      }
    });
  });
});

describe("explicit Axiom command handoff", () => {
  const axiomNow = "2026-11-16T17:00:00.000Z";
  const axiomThreadId = ThreadId.make("axiom-command-thread");
  const axiomInstanceId = ProviderInstanceId.make("axiom-command-account");
  const decodeClient = Schema.decodeUnknownSync(ClientOrchestrationCommand);
  const decodeDomain = Schema.decodeUnknownSync(OrchestrationCommand);
  const axiomThread: OrchestrationThread = {
    id: axiomThreadId,
    projectId: null,
    title: "Native commands",
    modelSelection: { instanceId: axiomInstanceId, model: "native-model" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    latestTurn: null,
    createdAt: axiomNow,
    updatedAt: axiomNow,
    archivedAt: null,
    deletedAt: null,
    messages: [],
    proposedPlans: [],
    activities: [],
    checkpoints: [],
    session: {
      threadId: axiomThreadId,
      status: "ready",
      providerName: "axiom",
      providerInstanceId: axiomInstanceId,
      runtimeMode: "approval-required",
      activeTurnId: null,
      lastError: null,
      updatedAt: axiomNow,
    },
  };
  const start = {
    type: "thread.turn.start" as const,
    commandId: CommandId.make("axiom-explicit-command"),
    threadId: axiomThreadId,
    message: {
      messageId: MessageId.make("axiom-command-message"),
      role: "user" as const,
      text: "/help",
      attachments: [],
    },
    modelSelection: axiomThread.modelSelection,
    runtimeMode: axiomThread.runtimeMode,
    interactionMode: axiomThread.interactionMode,
    createdAt: axiomNow,
  };
  const decideAxiom = (command: unknown, current = axiomThread) =>
    decideOrchestrationCommand({
      command: decodeDomain(command),
      readModel: {
        snapshotSequence: 0,
        projects: [],
        threads: [current],
        updatedAt: axiomNow,
      },
    });

  it("retains selected command intent through client decoding and durable turn admission", async () => {
    const selected = decodeClient({ ...start, axiomCommand: { name: "help" } });
    const events = await Effect.runPromise(decideAxiom(selected));
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "thread.turn-start-requested",
          payload: expect.objectContaining({ axiomCommand: { name: "help" } }),
        }),
      ]),
    );
  });

  it("keeps a pasted slash prompt free of native command intent", async () => {
    const literal = decodeClient(start);
    const events = await Effect.runPromise(decideAxiom(literal));
    expect(Array.isArray(events)).toBe(true);
    for (const event of Array.isArray(events) ? events : [events])
      expect(event.payload).not.toHaveProperty("axiomCommand");
  });

  it("refuses to convert selected commands into steering when the canonical turn is busy", async () => {
    const activeTurnId = TurnId.make("axiom-active-turn");
    const busy: OrchestrationThread = {
      ...axiomThread,
      session: { ...axiomThread.session!, status: "running", activeTurnId },
    };
    const selected = decodeClient({ ...start, axiomCommand: { name: "help" } });
    expect(await Effect.runPromise(Effect.exit(decideAxiom(selected, busy)))).toMatchObject({
      _tag: "Failure",
    });
    const steer = decodeClient({
      type: "thread.turn.steer",
      commandId: "axiom-command-steer",
      threadId: axiomThreadId,
      message: start.message,
      axiomCommand: { name: "help" },
      createdAt: axiomNow,
    });
    expect(await Effect.runPromise(Effect.exit(decideAxiom(steer, busy)))).toMatchObject({
      _tag: "Failure",
    });
  });

  it("refuses selected command intent on unattended scheduled input", async () => {
    const command: OrchestrationCommand = {
      ...start,
      commandId: CommandId.make("server:scheduled-native-command"),
      axiomCommand: { name: "help" },
      scheduledFollowUp: {
        scheduleId: "schedule",
        runId: "run",
        revision: 1,
        expectedModelSelection: axiomThread.modelSelection,
        expectedRuntimeMode: axiomThread.runtimeMode,
        expectedInteractionMode: axiomThread.interactionMode,
      },
    };
    expect(await Effect.runPromise(Effect.exit(decideAxiom(command)))).toMatchObject({
      _tag: "Failure",
    });
  });
});

describe("retired native Codex review", () => {
  const reviewNow = "2026-10-05T00:00:00.000Z";
  const reviewThreadId = ThreadId.make("native-review-chat");
  const selection = {
    instanceId: ProviderInstanceId.make("codex-personal"),
    model: "gpt-6.1-sol",
    options: [],
  };
  const ordinaryCommand: typeof ThreadTurnStartCommand.Type = {
    type: "thread.turn.start",
    commandId: CommandId.make("review-command"),
    threadId: reviewThreadId,
    message: {
      messageId: MessageId.make("review-message"),
      role: "user",
      text: "Review the changes.",
      attachments: [],
    },
    modelSelection: selection,
    runtimeMode: "approval-required",
    interactionMode: "default",
    createdAt: reviewNow,
  };
  const target = { type: "custom", instructions: "Inspect concurrency." } as const;

  it("rejects the retired field at command decoding and direct dispatch", async () => {
    const legacyCommand = { ...ordinaryCommand, codexReview: target };
    for (const schema of [ClientOrchestrationCommand, ThreadTurnStartCommand]) {
      const decode = Schema.decodeUnknownExit(schema);
      expect(decode(ordinaryCommand)._tag).toBe("Success");
      expect(decode(legacyCommand)._tag).toBe("Failure");
    }
    const readModel: OrchestrationReadModel = {
      snapshotSequence: 1,
      projects: [],
      threads: [
        {
          ...makeThread(),
          id: reviewThreadId,
          projectId: null,
          title: "Review",
          modelSelection: selection,
          runtimeMode: "approval-required",
          latestTurn: null,
          createdAt: reviewNow,
          updatedAt: reviewNow,
          session: null,
        },
      ],
      updatedAt: reviewNow,
    };
    await expect(
      Effect.runPromise(
        decideOrchestrationCommand({
          command: legacyCommand as unknown as typeof ThreadTurnStartCommand.Type,
          readModel,
        }),
      ),
    ).rejects.toThrow("Native Codex review has been removed.");
  });

  it("rejects a legacy daemon request before it can become a provider prompt", () => {
    const decode = Schema.decodeUnknownExit(ProviderSendTurnInput);
    const request = { threadId: reviewThreadId, input: ordinaryCommand.message.text };
    expect(decode(request)._tag).toBe("Success");
    expect(decode({ ...request, codexReview: target })._tag).toBe("Failure");
    expect(decode({ ...request, codexReview: null })._tag).toBe("Failure");
  });

  it("retains the target when decoding a recorded review intent", () => {
    const decode = Schema.decodeUnknownSync(ThreadTurnStartRequestedPayload);
    expect(
      decode({
        threadId: reviewThreadId,
        messageId: ordinaryCommand.message.messageId,
        createdAt: reviewNow,
        codexReview: target,
      }),
    ).toHaveProperty("codexReview", target);
  });
});

describe("Axiom idle compaction admission", () => {
  const compactNow = "2026-11-16T00:00:00.000Z";
  const compactThreadId = ThreadId.make("axiom-compaction");
  const compactInstanceId = ProviderInstanceId.make("axiom-personal");
  const makeCompactThread = (): OrchestrationThread => ({
    id: compactThreadId,
    projectId: null,
    title: "Axiom compaction",
    modelSelection: { instanceId: compactInstanceId, model: "native-model" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    latestTurn: null,
    createdAt: compactNow,
    updatedAt: compactNow,
    archivedAt: null,
    deletedAt: null,
    messages: [],
    proposedPlans: [],
    activities: [],
    checkpoints: [],
    session: {
      threadId: compactThreadId,
      status: "ready",
      providerName: "axiom",
      providerInstanceId: compactInstanceId,
      runtimeMode: "approval-required",
      activeTurnId: null,
      lastError: null,
      updatedAt: compactNow,
    },
  });
  const compactCommand = () => ({
    type: "thread.compact" as const,
    commandId: CommandId.make("compact-native-axiom"),
    threadId: compactThreadId,
    providerInstanceId: compactInstanceId,
    createdAt: compactNow,
  });
  const decideCompact = (current = makeCompactThread(), input = compactCommand()) =>
    decideOrchestrationCommand({
      command: input,
      readModel: {
        snapshotSequence: 1,
        projects: [],
        threads: [current],
        updatedAt: compactNow,
      },
    });

  it("admits native compaction for the exact existing Axiom session", async () => {
    const event = await Effect.runPromise(decideCompact());
    expect(event).toMatchObject({
      type: "thread.compaction-requested",
      payload: { threadId: compactThreadId, providerInstanceId: compactInstanceId },
    });
  });

  it("refuses a different instance and active native work", async () => {
    expect(
      (
        await Effect.runPromise(
          Effect.exit(
            decideCompact(makeCompactThread(), {
              ...compactCommand(),
              providerInstanceId: ProviderInstanceId.make("axiom-other"),
            }),
          ),
        )
      )._tag,
    ).toBe("Failure");
    const idle = makeCompactThread();
    const running: OrchestrationThread = {
      ...idle,
      session: { ...idle.session!, status: "running", activeTurnId: TurnId.make("active-turn") },
    };
    expect((await Effect.runPromise(Effect.exit(decideCompact(running))))._tag).toBe("Failure");
  });
});

describe("decider deletion flows", () => {
  const asProjectId = (value: string): ProjectId => ProjectId.make(value);
  const asThreadId = (value: string): ThreadId => ThreadId.make(value);

  async function seedDeleteReadModel(): Promise<OrchestrationReadModel> {
    const deleteNow = "2026-01-01T00:00:00.000Z";
    const initial = createEmptyReadModel(deleteNow);
    const withProject = await Effect.runPromise(
      projectEvent(initial, {
        sequence: 1,
        eventId: EventId.make("evt-project-create"),
        aggregateKind: "project",
        aggregateId: asProjectId("project-delete"),
        type: "project.created",
        occurredAt: deleteNow,
        commandId: CommandId.make("cmd-project-create"),
        causationEventId: null,
        correlationId: CommandId.make("cmd-project-create"),
        metadata: {},
        payload: {
          projectId: asProjectId("project-delete"),
          title: "Project Delete",
          workspaceRoot: "/tmp/project-delete",
          defaultModelSelection: null,
          scripts: [],
          createdAt: deleteNow,
          updatedAt: deleteNow,
        },
      }),
    );

    const withFirstThread = await Effect.runPromise(
      projectEvent(withProject, {
        sequence: 2,
        eventId: EventId.make("evt-thread-create-1"),
        aggregateKind: "thread",
        aggregateId: asThreadId("thread-delete-1"),
        type: "thread.created",
        occurredAt: deleteNow,
        commandId: CommandId.make("cmd-thread-create-1"),
        causationEventId: null,
        correlationId: CommandId.make("cmd-thread-create-1"),
        metadata: {},
        payload: {
          threadId: asThreadId("thread-delete-1"),
          projectId: asProjectId("project-delete"),
          title: "Thread Delete 1",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          branch: null,
          worktreePath: null,
          createdAt: deleteNow,
          updatedAt: deleteNow,
        },
      }),
    );

    return Effect.runPromise(
      projectEvent(withFirstThread, {
        sequence: 3,
        eventId: EventId.make("evt-thread-create-2"),
        aggregateKind: "thread",
        aggregateId: asThreadId("thread-delete-2"),
        type: "thread.created",
        occurredAt: deleteNow,
        commandId: CommandId.make("cmd-thread-create-2"),
        causationEventId: null,
        correlationId: CommandId.make("cmd-thread-create-2"),
        metadata: {},
        payload: {
          threadId: asThreadId("thread-delete-2"),
          projectId: asProjectId("project-delete"),
          title: "Thread Delete 2",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          branch: null,
          worktreePath: null,
          createdAt: deleteNow,
          updatedAt: deleteNow,
        },
      }),
    );
  }

  type PlannedEvent = Omit<OrchestrationEvent, "sequence">;

  function normalizeDeleteEvent(event: PlannedEvent | ReadonlyArray<PlannedEvent>) {
    const events = Array.isArray(event) ? event : [event];
    return events.map((entry) => {
      switch (entry.type) {
        case "thread.deleted":
          return {
            type: entry.type,
            aggregateKind: entry.aggregateKind,
            aggregateId: entry.aggregateId,
            commandId: entry.commandId,
            correlationId: entry.correlationId,
            payload: { threadId: entry.payload.threadId },
          };
        case "project.deleted":
          return {
            type: entry.type,
            aggregateKind: entry.aggregateKind,
            aggregateId: entry.aggregateId,
            commandId: entry.commandId,
            correlationId: entry.correlationId,
            payload: { projectId: entry.payload.projectId },
          };
        default:
          return entry;
      }
    });
  }

  it("rejects deleting a non-empty project without force", async () => {
    const readModel = await seedDeleteReadModel();

    await expect(
      Effect.runPromise(
        decideOrchestrationCommand({
          command: {
            type: "project.delete",
            commandId: CommandId.make("cmd-project-delete-no-force"),
            projectId: asProjectId("project-delete"),
          },
          readModel,
        }),
      ),
    ).rejects.toThrow("cannot be deleted without force=true");
  });

  it("reuses thread.delete semantics when force-deleting a non-empty project", async () => {
    const readModel = await seedDeleteReadModel();
    const projectDeleteCommand: Extract<OrchestrationCommand, { type: "project.delete" }> = {
      type: "project.delete",
      commandId: CommandId.make("cmd-project-delete-force"),
      projectId: asProjectId("project-delete"),
      force: true,
    };

    const forcedResult = await Effect.runPromise(
      decideOrchestrationCommand({
        command: projectDeleteCommand,
        readModel,
      }),
    );
    const forcedEvents = Array.isArray(forcedResult) ? forcedResult : [forcedResult];

    expect(forcedEvents.map((event) => event.type)).toEqual([
      "thread.deleted",
      "thread.deleted",
      "project.deleted",
    ]);

    let sequentialReadModel = readModel;
    let nextSequence = readModel.snapshotSequence;
    const sequentialEvents: PlannedEvent[] = [];
    for (const nextCommand of [
      {
        type: "thread.delete",
        commandId: projectDeleteCommand.commandId,
        threadId: asThreadId("thread-delete-1"),
      },
      {
        type: "thread.delete",
        commandId: projectDeleteCommand.commandId,
        threadId: asThreadId("thread-delete-2"),
      },
      {
        type: "project.delete",
        commandId: projectDeleteCommand.commandId,
        projectId: asProjectId("project-delete"),
      },
    ] satisfies ReadonlyArray<OrchestrationCommand>) {
      const decided = await Effect.runPromise(
        decideOrchestrationCommand({
          command: nextCommand,
          readModel: sequentialReadModel,
        }),
      );
      const nextEvents = Array.isArray(decided) ? decided : [decided];
      sequentialEvents.push(...nextEvents);
      for (const nextEvent of nextEvents) {
        nextSequence += 1;
        sequentialReadModel = await Effect.runPromise(
          projectEvent(sequentialReadModel, {
            ...nextEvent,
            sequence: nextSequence,
          }),
        );
      }
    }

    expect(normalizeDeleteEvent(forcedResult)).toEqual(normalizeDeleteEvent(sequentialEvents));
  });
});

describe("durable explicit delivery priority", () => {
  const priorityNow = "2026-10-05T00:00:00.000Z";
  const priorityThreadId = ThreadId.make("priority-chat");
  const selection = {
    instanceId: ProviderInstanceId.make("claude-account"),
    model: "claude-fable-5-1",
    options: [],
  };
  const priorityThread: OrchestrationThread = {
    id: priorityThreadId,
    projectId: null,
    title: "Priority",
    modelSelection: selection,
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    latestTurn: null,
    createdAt: priorityNow,
    updatedAt: priorityNow,
    archivedAt: null,
    deletedAt: null,
    messages: [],
    proposedPlans: [],
    activities: [],
    checkpoints: [],
    session: null,
  };

  it("preserves omitted and explicit delivery priority when starting or steering", async () => {
    for (const priority of [undefined, "now", "next", "later"] as const) {
      for (const active of [false, true]) {
        const command: typeof ThreadTurnStartCommand.Type = {
          type: "thread.turn.start",
          commandId: CommandId.make("priority-send"),
          threadId: priorityThreadId,
          message: {
            messageId: MessageId.make("priority-message"),
            role: "user",
            text: "Guidance",
            attachments: [],
          },
          modelSelection: selection,
          runtimeMode: "approval-required",
          interactionMode: "default",
          createdAt: priorityNow,
          ...(priority ? { deliveryPriority: priority } : {}),
        };
        const current = active
          ? {
              ...priorityThread,
              session: {
                threadId: priorityThreadId,
                providerName: "claudeAgent",
                providerInstanceId: selection.instanceId,
                runtimeMode: "approval-required" as const,
                activeTurnId: TurnId.make("running-turn"),
                status: "running" as const,
                lastError: null,
                updatedAt: priorityNow,
              },
            }
          : priorityThread;
        const decided = await Effect.runPromise(
          decideOrchestrationCommand({
            command,
            readModel: {
              snapshotSequence: 1,
              projects: [],
              threads: [current],
              updatedAt: priorityNow,
            },
          }),
        );
        const events = Array.isArray(decided) ? decided : [decided];
        const event = events.find(
          (entry) =>
            entry.type === (active ? "thread.turn-steer-requested" : "thread.turn-start-requested"),
        );
        expect(event).toBeDefined();
        expect((event?.payload as { deliveryPriority?: string }).deliveryPriority).toBe(priority);
        if (active && priority && event?.type === "thread.turn-steer-requested") {
          expect(event.payload.expectedPrioritySession).toEqual({
            providerInstanceId: selection.instanceId,
            subagentRuntimeId: null,
            activeTurnId: "running-turn",
          });
        }
        expect(events.filter((entry) => entry.type === "thread.message-sent")).toHaveLength(1);
      }
    }
  });

  it("binds explicit priority steering to the observed account, runtime and turn", async () => {
    const activeTurnId = TurnId.make("priority-bound-turn");
    const subagentRuntimeId = "b4613f5d-dd81-4c5d-a49f-8f51e331ef51";
    const session: NonNullable<OrchestrationThread["session"]> = {
      threadId: priorityThreadId,
      providerName: "claudeAgent",
      providerInstanceId: selection.instanceId,
      subagentRuntimeId,
      runtimeMode: "approval-required",
      activeTurnId,
      status: "running",
      lastError: null,
      updatedAt: priorityNow,
    };
    const expectedPrioritySession = {
      providerInstanceId: selection.instanceId,
      subagentRuntimeId,
      activeTurnId,
    };
    const makeSteer = (
      deliveryPriority: "now" | "next" | "later",
      withExpected = true,
    ): Extract<OrchestrationCommand, { type: "thread.turn.steer" }> => ({
      type: "thread.turn.steer",
      commandId: CommandId.make(`bound-priority-${deliveryPriority}`),
      threadId: priorityThreadId,
      deliveryPriority,
      ...(withExpected ? { expectedPrioritySession } : {}),
      message: {
        messageId: MessageId.make("bound-message"),
        role: "user",
        text: "Guidance",
        attachments: [],
      },
      createdAt: priorityNow,
    });
    const decidePriority = (
      currentSession: OrchestrationThread["session"],
      input: Extract<OrchestrationCommand, { type: "thread.turn.steer" }>,
    ) =>
      Effect.runPromise(
        decideOrchestrationCommand({
          command: input,
          readModel: {
            snapshotSequence: 1,
            projects: [],
            threads: [{ ...priorityThread, session: currentSession }],
            updatedAt: priorityNow,
          },
        }),
      );
    for (const deliveryPriority of ["now", "next", "later"] as const) {
      const result = await decidePriority(session, makeSteer(deliveryPriority));
      expect(result).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: "thread.turn-steer-requested",
            payload: expect.objectContaining({
              deliveryPriority,
              expectedPrioritySession,
              expectedTurnId: activeTurnId,
            }),
          }),
        ]),
      );
    }
    const nowCommand = makeSteer("now");
    for (const changed of [
      { ...session, providerInstanceId: ProviderInstanceId.make("claude-other") },
      { ...session, providerName: "codex" },
      { ...session, subagentRuntimeId: "a992f68b-fdb9-49b7-bc63-cc662b177b46" },
      { ...session, subagentRuntimeId: null },
      { ...session, activeTurnId: TurnId.make("new-turn") },
      { ...session, status: "ready" as const, activeTurnId: null },
      null,
    ]) {
      await expect(decidePriority(changed, nowCommand)).rejects.toThrow(
        "explicit-priority Claude session changed",
      );
    }
    await expect(decidePriority(session, makeSteer("now", false))).rejects.toThrow(
      "explicit-priority Claude session changed",
    );
    // Unknown runtime must match unknown runtime, never any later known one.
    const legacy = {
      ...nowCommand,
      expectedPrioritySession: { ...expectedPrioritySession, subagentRuntimeId: null },
    };
    await expect(
      decidePriority({ ...session, subagentRuntimeId: null }, legacy),
    ).resolves.toBeDefined();
    await expect(decidePriority(session, legacy)).rejects.toThrow(
      "explicit-priority Claude session changed",
    );
  });
});

describe("runtime recovery admission", () => {
  const recoveryNow = "2026-09-16T01:00:00.000Z";
  const recoveryThreadId = ThreadId.make("runtime-recovery-thread");
  const recoveryTurnId = TurnId.make("runtime-recovery-lost-turn");
  const recoverySelection = {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-6-astra",
    options: [{ id: "reasoningEffort", value: "max" }],
  };
  const decodeStartCommand = Schema.decodeUnknownSync(ThreadTurnStartCommand);

  function makeRecoveryThread(): OrchestrationThread {
    return {
      id: recoveryThreadId,
      projectId: ProjectId.make("runtime-recovery-project"),
      title: "Runtime recovery",
      modelSelection: recoverySelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      latestTurn: {
        turnId: recoveryTurnId,
        state: "interrupted",
        requestedAt: recoveryNow,
        startedAt: recoveryNow,
        completedAt: recoveryNow,
        assistantMessageId: null,
      },
      createdAt: recoveryNow,
      updatedAt: recoveryNow,
      archivedAt: null,
      deletedAt: null,
      messages: [],
      proposedPlans: [],
      activities: [],
      checkpoints: [],
      session: {
        threadId: recoveryThreadId,
        status: "stopped",
        providerName: "codex",
        providerInstanceId: recoverySelection.instanceId,
        runtimeMode: "full-access",
        activeTurnId: null,
        lastError: null,
        updatedAt: recoveryNow,
      },
    };
  }

  function makeRecoveryCommand(): typeof ThreadTurnStartCommand.Type {
    return {
      type: "thread.turn.start",
      commandId: CommandId.make("server:runtime-recovery"),
      threadId: recoveryThreadId,
      message: {
        messageId: MessageId.make("runtime-recovery-message"),
        role: "user",
        text: "Continue the interrupted work.",
        attachments: [],
      },
      modelSelection: recoverySelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      runtimeRecovery: {
        sourceEventSequence: 10,
        turnId: recoveryTurnId,
        sessionUpdatedAt: recoveryNow,
      },
      createdAt: recoveryNow,
    };
  }

  function decideRecovery(
    thread = makeRecoveryThread(),
    command = makeRecoveryCommand(),
    runtimeRecoveryBarrierVerified = true,
  ) {
    return decideOrchestrationCommand({
      command,
      readModel: {
        snapshotSequence: 10,
        projects: [],
        threads: [thread],
        updatedAt: recoveryNow,
      },
      runtimeRecoveryBarrierVerified,
    });
  }

  it("allows an old-to-new failed-session CAS only with the engine's exact authenticated generation-transfer proof", async () => {
    const previous = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000089");
    const replacement = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000090");
    const base = makeRecoveryThread();
    const thread: OrchestrationThread = {
      ...base,
      latestTurn: { ...base.latestTurn!, state: "error" },
      session: {
        ...base.session!,
        status: "ready",
        subagentRuntimeId: previous,
        lastError: "Original root failed.",
      },
    };
    const command: Extract<OrchestrationCommand, { type: "thread.session.set" }> = {
      type: "thread.session.set",
      commandId: CommandId.make("server:exact-cold-failure-association"),
      threadId: recoveryThreadId,
      expectedSessionLifecycle: sessionLifecycleSnapshot(thread.session),
      expectedSubagentRuntimeId: previous,
      codexFailedRoot: {
        turnId: TurnId.make("cold-terminal-before-start"),
        previousTurnId: recoveryTurnId,
        messageId: MessageId.make("cold-accepted-message"),
        intentSequence: 12,
        requestedAt: recoveryNow,
        completedAt: "2026-09-16T01:00:03.000Z",
      },
      session: {
        ...thread.session!,
        subagentRuntimeId: replacement,
        status: "ready",
        activeTurnId: null,
        lastError: "Replacement root failed.",
        updatedAt: "2026-09-16T01:00:03.000Z",
      },
      createdAt: "2026-09-16T01:00:03.000Z",
    };
    const decideTransfer = (current: OrchestrationThread, authority: boolean) =>
      decideOrchestrationCommand({
        command,
        codexFailedRootVerified: true,
        codexFailedRootGenerationTransferVerified: authority,
        readModel: {
          snapshotSequence: 14,
          projects: [],
          threads: [current],
          updatedAt: recoveryNow,
        },
      });
    await expect(Effect.runPromise(decideTransfer(thread, false))).rejects.toThrow();
    const event = await Effect.runPromise(decideTransfer(thread, true));
    expect(event).toMatchObject({
      type: "thread.session-set",
      payload: {
        session: { subagentRuntimeId: replacement, status: "ready", activeTurnId: null },
        codexFailedRoot: command.codexFailedRoot,
      },
    });
    for (const current of [
      { ...thread, session: { ...thread.session!, status: "stopped" as const } },
      { ...thread, session: { ...thread.session!, activeTurnId: TurnId.make("new-root") } },
      { ...thread, session: { ...thread.session!, subagentRuntimeId: replacement } },
      { ...thread, archivedAt: recoveryNow },
      {
        ...thread,
        modelSelection: { ...recoverySelection, instanceId: ProviderInstanceId.make("peer") },
      },
    ])
      await expect(Effect.runPromise(decideTransfer(current, true))).rejects.toThrow();
  });

  it("requires engine-authenticated acceptance and the exact failed-context CAS for terminal association", async () => {
    const runtimeId = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000142");
    const nextTurnId = TurnId.make("accepted-failed-continuation");
    const completedAt = "2026-09-16T01:00:03.000Z";
    const base = makeRecoveryThread();
    const thread: OrchestrationThread = {
      ...base,
      latestTurn: { ...base.latestTurn!, state: "error" },
      session: {
        ...base.session!,
        status: "ready",
        subagentRuntimeId: runtimeId,
        lastError: "Root failed.",
      },
    };
    const command: Extract<OrchestrationCommand, { type: "thread.session.set" }> = {
      type: "thread.session.set",
      commandId: CommandId.make("server:associate-exact-failed-root"),
      threadId: recoveryThreadId,
      expectedSessionLifecycle: sessionLifecycleSnapshot(thread.session),
      expectedSubagentRuntimeId: runtimeId,
      codexFailedRoot: {
        turnId: nextTurnId,
        previousTurnId: recoveryTurnId,
        messageId: MessageId.make("accepted-failed-message"),
        intentSequence: 12,
        requestedAt: recoveryNow,
        completedAt,
      },
      session: { ...thread.session!, status: "ready", activeTurnId: null, updatedAt: completedAt },
      createdAt: completedAt,
    };
    const associate = (current = thread, candidate = command, verified = true) =>
      decideOrchestrationCommand({
        command: candidate,
        codexFailedRootVerified: verified,
        readModel: {
          snapshotSequence: 14,
          projects: [],
          threads: [current],
          updatedAt: recoveryNow,
        },
      });
    const event = await Effect.runPromise(associate());
    expect(event).toMatchObject({
      type: "thread.session-set",
      payload: {
        codexFailedRoot: command.codexFailedRoot,
        session: { status: "ready", activeTurnId: null },
      },
    });
    for (const [current, candidate, verified] of [
      [thread, command, false],
      [thread, { ...command, commandId: CommandId.make("client:associate-failed-root") }, true],
      [thread, { ...command, expectedSessionLifecycle: undefined }, true],
      [thread, { ...command, expectedSubagentRuntimeId: undefined }, true],
      [{ ...thread, session: { ...thread.session!, status: "stopped" as const } }, command, true],
      [
        { ...thread, session: { ...thread.session!, activeTurnId: TurnId.make("newer-root") } },
        command,
        true,
      ],
      [
        {
          ...thread,
          session: {
            ...thread.session!,
            subagentRuntimeId: SubagentRuntimeId.make("00000000-0000-4000-8000-000000000143"),
          },
        },
        command,
        true,
      ],
      [
        {
          ...thread,
          modelSelection: { ...recoverySelection, instanceId: ProviderInstanceId.make("peer") },
        },
        command,
        true,
      ],
      [
        { ...thread, latestTurn: { ...thread.latestTurn!, turnId: TurnId.make("newer-root") } },
        command,
        true,
      ],
      [{ ...thread, archivedAt: recoveryNow }, command, true],
      [
        thread,
        {
          ...command,
          session: { ...command.session, status: "running" as const, activeTurnId: nextTurnId },
        },
        true,
      ],
      [thread, { ...command, session: { ...command.session, updatedAt: recoveryNow } }, true],
    ] as const) {
      expect(
        (await Effect.runPromise(Effect.exit(associate(current, candidate, verified))))._tag,
      ).toBe("Failure");
    }
    expect(() => decodeClientCommand(command)).toThrow();
  });

  it("admits only an exact ready failed Codex generation for transient continuation", async () => {
    const runtimeId = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000142");
    const thread = makeRecoveryThread();
    const transientThread: OrchestrationThread = {
      ...thread,
      latestTurn: { ...thread.latestTurn!, state: "error" },
      session: { ...thread.session!, status: "ready", subagentRuntimeId: runtimeId },
    };
    const command = makeRecoveryCommand();
    const transientCommand = {
      ...command,
      runtimeRecovery: {
        ...command.runtimeRecovery!,
        codexTransientFailure: {
          providerInstanceId: recoverySelection.instanceId,
          subagentRuntimeId: runtimeId,
          chainSourceEventSequence: 10,
          retryAttempt: 30,
        },
      },
    };
    expect(
      await Effect.runPromise(decideRecovery(transientThread, transientCommand)),
    ).toMatchObject([
      { type: "thread.message-sent" },
      {
        type: "thread.turn-start-requested",
        payload: {
          runtimeRecovery: transientCommand.runtimeRecovery,
        },
      },
    ]);
    for (const modified of [
      { ...transientThread, session: { ...transientThread.session!, status: "stopped" as const } },
      {
        ...transientThread,
        session: { ...transientThread.session!, subagentRuntimeId: undefined },
      },
      {
        ...transientThread,
        session: {
          ...transientThread.session!,
          providerInstanceId: ProviderInstanceId.make("peer"),
        },
      },
      { ...transientThread, session: { ...transientThread.session!, providerName: "claudeAgent" } },
      {
        ...transientThread,
        latestTurn: { ...transientThread.latestTurn!, state: "completed" as const },
      },
      {
        ...transientThread,
        session: { ...transientThread.session!, activeTurnId: TurnId.make("new-root") },
      },
    ]) {
      expect(
        (await Effect.runPromise(Effect.exit(decideRecovery(modified, transientCommand))))._tag,
      ).toBe("Failure");
    }
    expect(() =>
      decodeStartCommand({
        ...transientCommand,
        runtimeRecovery: {
          ...transientCommand.runtimeRecovery,
          codexTransientFailure: {
            ...transientCommand.runtimeRecovery.codexTransientFailure,
            retryAttempt: 31,
          },
        },
      }),
    ).toThrow();
    expect(
      decodeClientCommand({ ...transientCommand, commandId: "client:transient" }),
    ).not.toHaveProperty("runtimeRecovery");
  });

  it("retains the exact server guard on the admitted start intent", async () => {
    const events = await Effect.runPromise(decideRecovery());
    expect(Array.isArray(events)).toBe(true);
    expect(events).toMatchObject([
      { type: "thread.message-sent" },
      {
        type: "thread.turn-start-requested",
        payload: {
          runtimeRecovery: makeRecoveryCommand().runtimeRecovery,
          modelSelection: recoverySelection,
        },
      },
    ]);
  });

  it("never admits recovery without trusted durable barrier verification", async () => {
    expect(
      await Effect.runPromise(
        Effect.exit(decideRecovery(makeRecoveryThread(), makeRecoveryCommand(), false)),
      ),
    ).toMatchObject({ _tag: "Failure" });
  });

  it("rejects modified or stale session state before creating a user message or steer", async () => {
    const mutations = [
      (thread: OrchestrationThread) => ({
        ...thread,
        session: { ...thread.session!, status: "running" as const, activeTurnId: recoveryTurnId },
      }),
      (thread: OrchestrationThread) => ({
        ...thread,
        session: { ...thread.session!, activeTurnId: TurnId.make("new-turn") },
      }),
      (thread: OrchestrationThread) => ({
        ...thread,
        session: { ...thread.session!, updatedAt: "2026-09-16T01:00:01.000Z" },
      }),
      (thread: OrchestrationThread) => ({
        ...thread,
        latestTurn: { ...thread.latestTurn!, turnId: TurnId.make("new-turn") },
      }),
      (thread: OrchestrationThread) => ({ ...thread, archivedAt: recoveryNow }),
      (thread: OrchestrationThread) => ({ ...thread, deletedAt: recoveryNow }),
      (thread: OrchestrationThread) => ({ ...thread, session: null }),
      (thread: OrchestrationThread) => ({
        ...thread,
        modelSelection: { ...recoverySelection, instanceId: ProviderInstanceId.make("other") },
      }),
      (thread: OrchestrationThread) => ({
        ...thread,
        modelSelection: {
          ...recoverySelection,
          options: [{ id: "reasoningEffort", value: "ultra" }],
        },
      }),
      (thread: OrchestrationThread) => ({
        ...thread,
        runtimeMode: "approval-required" as const,
      }),
      (thread: OrchestrationThread) => ({
        ...thread,
        interactionMode: "plan" as const,
      }),
    ] as const;
    for (const modify of mutations) {
      const result = await Effect.runPromise(
        Effect.exit(decideRecovery(modify(makeRecoveryThread()))),
      );
      expect(result._tag).toBe("Failure");
    }
  });

  it("rejects internal recovery fields on a non-server command identity", async () => {
    const result = await Effect.runPromise(
      Effect.exit(
        decideRecovery(makeRecoveryThread(), {
          ...makeRecoveryCommand(),
          commandId: CommandId.make("client-recovery"),
        }),
      ),
    );
    expect(result._tag).toBe("Failure");
  });

  it("does not decode runtime-recovery authority from the client command schema", () => {
    const command = { ...makeRecoveryCommand(), commandId: CommandId.make("client-recovery") };
    const decoded = decodeClientCommand(command);
    expect(decoded).not.toHaveProperty("runtimeRecovery");
    expect(decodeStartCommand(makeRecoveryCommand()).runtimeRecovery).toEqual(
      makeRecoveryCommand().runtimeRecovery,
    );
  });
});

describe("scheduled follow-up idle-only admission", () => {
  const schedNow = "2026-10-04T10:00:00.000Z";
  const schedThreadId = ThreadId.make("scheduled-chat");
  const schedSelection = {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-6-astra",
    options: [{ id: "reasoningEffort", value: "ultra" }],
  };

  function makeSchedThread(): OrchestrationThread {
    return {
      id: schedThreadId,
      projectId: ProjectId.make("scheduled-project"),
      title: "Scheduled test",
      modelSelection: schedSelection,
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      latestTurn: null,
      createdAt: schedNow,
      updatedAt: schedNow,
      archivedAt: null,
      deletedAt: null,
      messages: [],
      proposedPlans: [],
      activities: [],
      checkpoints: [],
      session: null,
    };
  }

  function makeSchedCommand(): typeof ThreadTurnStartCommand.Type {
    return {
      type: "thread.turn.start",
      commandId: CommandId.make("server:scheduled:test-occurrence"),
      threadId: schedThreadId,
      message: {
        messageId: MessageId.make("scheduled-message"),
        role: "user",
        text: "Check the build results once.",
        attachments: [],
      },
      modelSelection: schedSelection,
      runtimeMode: "approval-required",
      interactionMode: "default",
      scheduledFollowUp: {
        scheduleId: "test-schedule",
        runId: "test-occurrence",
        revision: 1,
        expectedModelSelection: schedSelection,
        expectedRuntimeMode: "approval-required",
        expectedInteractionMode: "default",
      },
      createdAt: schedNow,
    };
  }

  function schedReadModel(thread = makeSchedThread()): OrchestrationReadModel {
    return { snapshotSequence: 10, projects: [], threads: [thread], updatedAt: schedNow };
  }

  function decideSched(
    thread = makeSchedThread(),
    command = makeSchedCommand(),
    scheduledFollowUpVerified = true,
  ) {
    return decideOrchestrationCommand({
      command,
      readModel: schedReadModel(thread),
      scheduledFollowUpVerified,
    });
  }

  it("rejects an explicit priority on a scheduled occurrence", async () => {
    for (const deliveryPriority of ["now", "next", "later"] as const) {
      await expect(
        Effect.runPromise(
          decideSched(makeSchedThread(), { ...makeSchedCommand(), deliveryPriority }),
        ),
      ).rejects.toThrow();
    }
  });

  it("retains exact server provenance without emitting any steer intent", async () => {
    const events = await Effect.runPromise(decideSched());
    expect(events).toMatchObject([
      { type: "thread.message-sent" },
      {
        type: "thread.turn-start-requested",
        payload: { scheduledFollowUp: makeSchedCommand().scheduledFollowUp },
      },
    ]);
  });

  it("requires authoritative durable occurrence verification", async () => {
    await expect(
      Effect.runPromise(decideSched(makeSchedThread(), makeSchedCommand(), false)),
    ).rejects.toThrow("Scheduled follow-up authorization no longer matches this chat.");
    await expect(
      Effect.runPromise(
        decideOrchestrationCommand({ command: makeSchedCommand(), readModel: schedReadModel() }),
      ),
    ).rejects.toThrow("Scheduled follow-up authorization no longer matches this chat.");
  });

  it("never steers a starting, running, or busy ready session", async () => {
    for (const status of ["starting", "running", "ready"] as const) {
      const thread: OrchestrationThread = {
        ...makeSchedThread(),
        session: {
          threadId: schedThreadId,
          providerName: "codex",
          providerInstanceId: schedSelection.instanceId,
          runtimeMode: "approval-required",
          activeTurnId: status === "ready" ? TurnId.make("busy-native-turn") : null,
          status,
          lastError: null,
          updatedAt: schedNow,
        },
      };
      await expect(Effect.runPromise(decideSched(thread))).rejects.toThrow(
        "Scheduled follow-up is waiting for an idle chat.",
      );
    }
  });

  it("rejects thread drift without creating a message", async () => {
    const mutations = [
      (thread: OrchestrationThread) => ({ ...thread, archivedAt: schedNow }),
      (thread: OrchestrationThread) => ({ ...thread, deletedAt: schedNow }),
      (thread: OrchestrationThread) => ({
        ...thread,
        modelSelection: { ...schedSelection, instanceId: ProviderInstanceId.make("other") },
      }),
      (thread: OrchestrationThread) => ({
        ...thread,
        modelSelection: { ...schedSelection, model: "gpt-6.1-sol" },
      }),
      (thread: OrchestrationThread) => ({
        ...thread,
        modelSelection: { ...schedSelection, options: [{ id: "reasoningEffort", value: "low" }] },
      }),
      (thread: OrchestrationThread) => ({ ...thread, runtimeMode: "full-access" as const }),
      (thread: OrchestrationThread) => ({ ...thread, interactionMode: "plan" as const }),
    ] as const;
    for (const mutate of mutations) {
      await expect(Effect.runPromise(decideSched(mutate(makeSchedThread())))).rejects.toThrow();
    }
  });

  it("allows a one-run same-account model override without changing the chat default", async () => {
    const command = {
      ...makeSchedCommand(),
      modelSelection: {
        ...schedSelection,
        model: "gpt-6.1-sol",
        options: [{ id: "reasoningEffort", value: "medium" }],
      },
    };
    const events = await Effect.runPromise(decideSched(makeSchedThread(), command));
    let state = schedReadModel();
    for (const event of Array.isArray(events) ? events : [events]) {
      state = await Effect.runPromise(
        projectEvent(state, { ...event, sequence: state.snapshotSequence + 1 }),
      );
    }
    expect(state.threads[0]?.modelSelection).toEqual(schedSelection);
    expect(events).toMatchObject([
      { type: "thread.message-sent" },
      { type: "thread.turn-start-requested", payload: { modelSelection: command.modelSelection } },
    ]);
  });

  it("rejects scheduled authority mutations on the command", async () => {
    const patches = [
      { commandId: CommandId.make("client:forged-schedule") },
      { modelSelection: { ...schedSelection, instanceId: ProviderInstanceId.make("other") } },
      { runtimeMode: "full-access" as const },
      { interactionMode: "plan" as const },
      { subagentLimits: { codex: 8 } },
      { codexContextWindowOverride: 500_000 },
      {
        runtimeRecovery: {
          sourceEventSequence: 1,
          turnId: TurnId.make("old"),
          sessionUpdatedAt: schedNow,
        },
      },
    ] as const;
    for (const patch of patches) {
      await expect(
        Effect.runPromise(decideSched(makeSchedThread(), { ...makeSchedCommand(), ...patch })),
      ).rejects.toThrow();
    }
  });

  it("strips schedule authority at the external client boundary", () => {
    const command = { ...makeSchedCommand(), commandId: CommandId.make("client:ordinary") };
    expect(decodeClientCommand(command)).not.toHaveProperty("scheduledFollowUp");
    expect(
      Schema.decodeUnknownSync(ThreadTurnStartCommand)(makeSchedCommand()).scheduledFollowUp,
    ).toEqual(makeSchedCommand().scheduledFollowUp);
  });
});

describe("subagent policy orchestration", () => {
  const limitsNow = "2026-10-03T00:00:00.000Z";
  const limitsThreadId = ThreadId.make("limits-source");
  const limitsInstanceId = ProviderInstanceId.make("codex");
  const create: Extract<OrchestrationCommand, { type: "thread.create" }> = {
    type: "thread.create",
    commandId: CommandId.make("limits-create"),
    threadId: limitsThreadId,
    projectId: null,
    title: "Limits fixture",
    modelSelection: { instanceId: limitsInstanceId, model: "synthetic" },
    subagentLimits: { codex: 4, claude: 2 },
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdAt: limitsNow,
  };
  const limitsSession = (overrides: Partial<OrchestrationSession> = {}): OrchestrationSession => ({
    threadId: limitsThreadId,
    status: "ready",
    providerName: "codex",
    providerInstanceId: limitsInstanceId,
    runtimeMode: "approval-required",
    activeTurnId: null,
    lastError: null,
    updatedAt: limitsNow,
    ...overrides,
  });
  async function applyLimits(
    command: OrchestrationCommand,
    readModel = createEmptyReadModel(limitsNow),
  ) {
    const decision = await Effect.runPromise(decideOrchestrationCommand({ command, readModel }));
    const planned = Array.isArray(decision) ? decision : [decision];
    const events: OrchestrationEvent[] = [];
    let next: OrchestrationReadModel = readModel;
    for (const entry of planned) {
      const event = Schema.decodeUnknownSync(OrchestrationEvent)({
        ...entry,
        sequence: next.snapshotSequence + 1,
      });
      events.push(event);
      next = await Effect.runPromise(projectEvent(next, event));
    }
    return { next, events };
  }
  const update = (fields: {
    subagentLimits?: { codex?: number; claude?: number };
    codexContextWindowOverride?: number | null;
    title?: string;
  }): OrchestrationCommand => ({
    type: "thread.meta.update",
    commandId: CommandId.make("limits-update"),
    threadId: limitsThreadId,
    ...fields,
  });
  const turn = (limits?: {
    codex?: number;
    claude?: number;
  }): Extract<OrchestrationCommand, { type: "thread.turn.start" }> => ({
    type: "thread.turn.start",
    commandId: CommandId.make("limits-turn"),
    threadId: limitsThreadId,
    message: {
      messageId: MessageId.make("limits-message"),
      role: "user",
      text: "Synthetic fixture",
      attachments: [],
    },
    ...(limits !== undefined ? { subagentLimits: limits } : {}),
    runtimeMode: "approval-required",
    interactionMode: "default",
    createdAt: limitsNow,
  });

  it("retains chat-local context intent, explicit Reset and omission without changing the reported materialized policy", async () => {
    let { next } = await applyLimits({ ...create, codexContextWindowOverride: 500_000 });
    expect(next.threads[0]?.codexContextWindowOverride).toBe(500_000);
    ({ next } = await applyLimits(update({ title: "Renamed" }), next));
    expect(next.threads[0]?.codexContextWindowOverride).toBe(500_000);
    ({ next } = await applyLimits(
      {
        type: "thread.session.set",
        commandId: CommandId.make("context-running"),
        threadId: limitsThreadId,
        session: limitsSession({
          status: "running",
          activeTurnId: TurnId.make("context-root"),
          codexContextWindowOverride: 500_000,
        }),
        createdAt: limitsNow,
      },
      next,
    ));
    ({ next } = await applyLimits(update({ codexContextWindowOverride: null }), next));
    expect(next.threads[0]?.codexContextWindowOverride).toBeNull();
    expect(next.threads[0]?.session?.codexContextWindowOverride).toBe(500_000);
    const steered = await applyLimits({ ...turn(), codexContextWindowOverride: 750_000 }, next);
    expect(steered.events.map((event) => event.type)).toEqual([
      "thread.meta-updated",
      "thread.message-sent",
      "thread.turn-steer-requested",
    ]);
    expect(steered.next.threads[0]?.codexContextWindowOverride).toBe(750_000);
    expect(steered.next.threads[0]?.session?.codexContextWindowOverride).toBe(500_000);
    expect(steered.next.threads[0]?.session?.activeTurnId).toBe(TurnId.make("context-root"));
  });

  it("makes active edits pending and a stale-ready submit a steer, never process reconfiguration", async () => {
    let { next } = await applyLimits(create);
    const activeTurnId = TurnId.make("active-root");
    ({ next } = await applyLimits(
      {
        type: "thread.session.set",
        commandId: CommandId.make("limits-running"),
        threadId: limitsThreadId,
        session: limitsSession({
          status: "running",
          activeTurnId,
          maxConcurrentSubagents: 4,
        }),
        createdAt: limitsNow,
      },
      next,
    ));
    ({ next } = await applyLimits(update({ subagentLimits: { codex: 6 } }), next));
    expect(next.threads[0]?.session?.maxConcurrentSubagents).toBe(4);
    const steered = await applyLimits(turn({ codex: 8 }), next);
    expect(steered.events.map((event) => event.type)).toEqual([
      "thread.meta-updated",
      "thread.message-sent",
      "thread.turn-steer-requested",
    ]);
    expect(steered.next.threads[0]?.subagentLimits).toEqual({ codex: 8 });
    expect(steered.next.threads[0]?.session?.maxConcurrentSubagents).toBe(4);
    expect(steered.next.threads[0]?.session?.activeTurnId).toBe(activeTurnId);
  });

  it("freezes explicit turn intent separately from prior configured process evidence", async () => {
    let { next } = await applyLimits(create);
    ({ next } = await applyLimits(
      {
        type: "thread.session.set",
        commandId: CommandId.make("limits-ready"),
        threadId: limitsThreadId,
        session: limitsSession({ maxConcurrentSubagents: 4 }),
        createdAt: limitsNow,
      },
      next,
    ));
    const started = await applyLimits(turn({}), next);
    expect(
      started.events.find((event) => event.type === "thread.turn-start-requested")?.payload,
    ).toHaveProperty("subagentLimits", {});
    expect(started.next.threads[0]?.subagentLimits).toEqual({});
    expect(started.next.threads[0]?.session?.maxConcurrentSubagents).toBe(4);
  });
});
