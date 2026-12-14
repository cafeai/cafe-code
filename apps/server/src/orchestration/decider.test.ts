import {
  ClientOrchestrationCommand,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  FollowUpQueueItemId,
  MAX_LIVE_THREAD_GROUPS_PER_OWNER,
  MAX_SERVER_FOLLOW_UPS_PER_THREAD,
  MessageId,
  type OrchestrationCommand,
  OrchestrationEvent,
  type OrchestrationQueuedFollowUp,
  type OrchestrationReadModel,
  type OrchestrationThread,
  ProjectId,
  ProviderInstanceId,
  ThreadGroupId,
  ThreadId,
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
    { name: "omitted", fields: {} },
    { name: "undefined", fields: { subagentRuntimeId: undefined } },
    { name: "null", fields: { subagentRuntimeId: null } },
  ] as const;
  for (const status of ["running", "starting"] as const) {
    it.each(
      absentRuntimeCases.flatMap((current) =>
        absentRuntimeCases.map((expected) => ({ current, expected })),
      ),
    )(
      `admits ${status} lifecycle with current $current.name and legacy expected $expected.name generation`,
      async ({ current, expected }) => {
        const original = makeThread();
        const observed = {
          ...original.session!,
          status,
          providerName: "grok",
          providerInstanceId: ProviderInstanceId.make("grok"),
          activeTurnId: status === "running" ? oldRoot : null,
        };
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
      },
    );
  }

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
