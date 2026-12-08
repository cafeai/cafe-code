// This file owns only server-side follow-up queue browser journeys; the shared module owns fixture lifecycle.
import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EventId,
  FollowUpQueueItemId,
  MessageId,
  ORCHESTRATION_WS_METHODS,
  type OrchestrationQueuedFollowUp,
  type OrchestrationReadModel,
  ProviderDriverKind,
  ProviderInstanceId,
  TurnId,
} from "@cafecode/contracts";
import { createModelCapabilities, createModelSelection } from "@cafecode/shared/model";
import { http, HttpResponse } from "msw";
import { describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";

import { createFollowUpQueuePersistence } from "./chat/followUpQueuePersistence";
import { createChatViewCallerOwner } from "./chatViewCallerOwner.test.fixture";
import {
  createSnapshotForTargetUser,
  DEFAULT_VIEWPORT,
  editButton,
  isoAt,
  LOCAL_ENVIRONMENT_ID,
  mountChatView,
  NOW_ISO,
  queuedSendButtons,
  registerChatViewBrowserHooks,
  rpcHarness,
  type TestFixture,
  THREAD_ID,
  waitForComposerEditor,
  waitForElement,
  worker,
  wsRequests,
} from "./ChatViewBrowser.shared";

const TINY_PNG_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

function enableServerFollowUpQueueCapability(
  fixture: TestFixture,
  liveSteer: "supported" | "unsupported" = "supported",
): void {
  fixture.serverConfig = {
    ...fixture.serverConfig,
    environment: {
      ...fixture.serverConfig.environment,
      capabilities: {
        ...fixture.serverConfig.environment.capabilities,
        serverFollowUpQueue: true,
      },
    },
    providers: fixture.serverConfig.providers.map((provider) => ({
      ...provider,
      models: [
        {
          slug: "gpt-5",
          name: "GPT-5",
          isCustom: false,
          capabilities: createModelCapabilities({ optionDescriptors: [] }),
        },
        ...provider.models,
      ],
      runtimeCapabilities: { liveSteer, threadGoals: "unsupported" },
    })),
  };
  fixture.welcome = {
    ...fixture.welcome,
    environment: {
      ...fixture.welcome.environment,
      capabilities: {
        ...fixture.welcome.environment.capabilities,
        serverFollowUpQueue: true,
      },
    },
  };
}

function makeServerQueuedItem(
  id: string,
  sortOrder: number,
  overrides: Partial<OrchestrationQueuedFollowUp> = {},
): OrchestrationQueuedFollowUp {
  return {
    id: FollowUpQueueItemId.make(id),
    sortOrder,
    revision: 1,
    promptText: `Queued server item ${id}`,
    attachments: [],
    modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5"),
    runtimeMode: "full-access",
    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    queuedAt: isoAt(1),
    updatedAt: isoAt(1),
    blockedCode: null,
    blockedReason: null,
    ...overrides,
  };
}

describe("ChatView server-side follow-up queue", () => {
  registerChatViewBrowserHooks();

  it("enqueues onto the server when running without client-side auto-dispatch on settle", async (context) => {
    const turnId = TurnId.make("turn-server-queue-running");
    const base = createSnapshotForTargetUser({
      targetMessageId: MessageId.make("msg-user-sq-1"),
      targetText: "Running prompt",
      provider: "codex",
      sessionStatus: "running",
      history: "essential",
    });
    const runningThread = {
      ...base.threads[0]!,
      modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5"),
      latestTurn: {
        turnId,
        state: "running" as const,
        requestedAt: isoAt(0),
        startedAt: isoAt(0),
        completedAt: null,
        assistantMessageId: null,
      },
      session: {
        ...base.threads[0]!.session!,
        activeTurnId: turnId,
      },
    };
    const snapshot: OrchestrationReadModel = {
      ...base,
      threads: [runningThread],
    };

    const owner = createChatViewCallerOwner(context, mountChatView, {
      label: "live-account-queue",
    });
    await owner.run(async () => {
      await owner.mount({
        viewport: DEFAULT_VIEWPORT,
        snapshot,
        configureFixture: (fixture) => enableServerFollowUpQueueCapability(fixture),
        resolveRpc: (body) =>
          body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand
            ? { sequence: snapshot.snapshotSequence + 1 }
            : undefined,
      });

      await owner.own("editor", () => waitForComposerEditor());
      await owner.own("draft", () =>
        page.getByTestId("composer-editor").fill("Follow-up from device A"),
      );
      const queueButton = await owner.own("controls", () =>
        waitForElement(
          () => document.querySelector<HTMLButtonElement>('button[aria-label="Queue message"]'),
          "Queue message button not found",
        ),
      );
      queueButton.click();

      const enqueueReq = await owner.own("ack", () =>
        vi.waitFor(() => {
          const match = wsRequests.find(
            (req) =>
              req._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              req.type === "thread.follow-up.enqueue",
          );
          expect(match).toBeDefined();
          return match!;
        }),
      );
      expect(enqueueReq).toMatchObject({
        type: "thread.follow-up.enqueue",
        threadId: THREAD_ID,
        promptText: "Follow-up from device A",
      });

      const enqueuedItem = makeServerQueuedItem(String(enqueueReq.itemId), 0, {
        promptText: "Follow-up from device A",
      });
      await owner.own("canonical", async () => {
        rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
          kind: "event",
          event: {
            sequence: snapshot.snapshotSequence + 1,
            eventId: EventId.make("evt-sq-enq-1"),
            aggregateKind: "thread",
            aggregateId: THREAD_ID,
            commandId: CommandId.make(String(enqueueReq.commandId)),
            causationEventId: null,
            correlationId: null,
            occurredAt: isoAt(2),
            metadata: {},
            type: "thread.follow-up-enqueued",
            payload: { threadId: THREAD_ID, item: enqueuedItem },
          },
        });
        await expect.element(page.getByText("1 message queued", { exact: true })).toBeVisible();

        // Simulate the active turn settling on the server without dispatching from client.
        rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
          kind: "event",
          event: {
            sequence: snapshot.snapshotSequence + 2,
            eventId: EventId.make("evt-sq-diff-1"),
            aggregateKind: "thread",
            aggregateId: THREAD_ID,
            commandId: null,
            causationEventId: null,
            correlationId: null,
            occurredAt: isoAt(3),
            metadata: {},
            type: "thread.turn-diff-completed",
            payload: {
              threadId: THREAD_ID,
              turnId,
              checkpointTurnCount: 1,
              checkpointRef: "refs/cafe/checkpoints/sq-1" as never,
              status: "ready",
              files: [],
              assistantMessageId: null,
              completedAt: isoAt(3),
            },
          },
        });
        rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
          kind: "event",
          event: {
            sequence: snapshot.snapshotSequence + 3,
            eventId: EventId.make("evt-sq-ready-1"),
            aggregateKind: "thread",
            aggregateId: THREAD_ID,
            commandId: null,
            causationEventId: null,
            correlationId: null,
            occurredAt: isoAt(3),
            metadata: {},
            type: "thread.session-set",
            payload: {
              threadId: THREAD_ID,
              session: {
                ...runningThread.session,
                status: "ready",
                activeTurnId: null,
                updatedAt: isoAt(3),
              },
            },
          },
        });
        await vi.waitFor(() => {
          expect(queuedSendButtons()).toHaveLength(1);
        });
      });

      expect(
        wsRequests.some(
          (req) =>
            req._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
            (req.type === "thread.turn.start" || req.type === "thread.follow-up.dispatch"),
        ),
      ).toBe(false);
    });
  });

  for (const { liveSteer, sessionStatus, expectedMode } of [
    { liveSteer: "supported" as const, sessionStatus: "running" as const, expectedMode: "steer" },
    {
      liveSteer: "unsupported" as const,
      sessionStatus: "running" as const,
      expectedMode: "interrupt-and-send",
    },
    { liveSteer: "supported" as const, sessionStatus: "ready" as const, expectedMode: "auto" },
  ]) {
    it(`dispatches thread.follow-up.send-now with mode ${expectedMode} (status=${sessionStatus}, liveSteer=${liveSteer})`, async (context) => {
      const turnId = TurnId.make("turn-send-now");
      const base = createSnapshotForTargetUser({
        targetMessageId: MessageId.make("msg-user-send-now"),
        targetText: "Base prompt",
        provider: "codex",
        sessionStatus,
        history: "essential",
      });
      const queuedItem = makeServerQueuedItem("sq-send-now-1", 0, {
        promptText: "Send now prompt",
      });
      const thread = {
        ...base.threads[0]!,
        modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5"),
        latestTurn:
          sessionStatus === "running"
            ? {
                turnId,
                state: "running" as const,
                requestedAt: isoAt(0),
                startedAt: isoAt(0),
                completedAt: null,
                assistantMessageId: null,
              }
            : null,
        session:
          sessionStatus === "running"
            ? { ...base.threads[0]!.session!, activeTurnId: turnId }
            : base.threads[0]!.session,
        queuedFollowUps: [queuedItem],
      };
      const snapshot: OrchestrationReadModel = {
        ...base,
        threads: [thread],
      };

      const owner = createChatViewCallerOwner(context, mountChatView, {
        label: "live-account-queue",
      });
      await owner.run(async () => {
        await owner.mount({
          viewport: DEFAULT_VIEWPORT,
          snapshot,
          configureFixture: (fixture) => enableServerFollowUpQueueCapability(fixture, liveSteer),
          resolveRpc: (body) =>
            body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand
              ? { sequence: snapshot.snapshotSequence + 1 }
              : undefined,
        });

        await owner.own("controls", () =>
          vi.waitFor(() => expect(queuedSendButtons()).toHaveLength(1)),
        );
        queuedSendButtons()[0]!.click();

        await owner.own("ack", () =>
          vi.waitFor(() => {
            const sendNowReq = wsRequests.find(
              (req) =>
                req._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                req.type === "thread.follow-up.send-now",
            );
            expect(sendNowReq).toMatchObject({
              type: "thread.follow-up.send-now",
              threadId: THREAD_ID,
              itemId: queuedItem.id,
              expectedRevision: 1,
              mode: expectedMode,
            });
          }),
        );
      });
    });
  }

  it("acquires setFollowUpEditHold, survives remote enqueue, preserves persisted image handle on save, and releases hold", async (context) => {
    const attachmentId = `${THREAD_ID}-00000000-0000-4000-8000-000000000001`;
    worker.use(
      http.get("*/attachments/*", () =>
        HttpResponse.arrayBuffer(TINY_PNG_BYTES.buffer.slice(0), {
          headers: { "Content-Type": "image/png" },
        }),
      ),
    );

    const turnId = TurnId.make("turn-server-edit");
    const base = createSnapshotForTargetUser({
      targetMessageId: MessageId.make("msg-user-edit"),
      targetText: "Running prompt",
      provider: "codex",
      sessionStatus: "running",
      history: "essential",
    });
    const item1 = makeServerQueuedItem("sq-edit-1", 0, {
      promptText: "Original prompt with image",
      attachments: [
        {
          type: "image",
          id: attachmentId,
          name: "kept.png",
          mimeType: "image/png",
          sizeBytes: TINY_PNG_BYTES.byteLength,
        },
      ],
    });
    const item2 = makeServerQueuedItem("sq-remote-2", 1, {
      promptText: "Remote item from device B",
    });
    const snapshot: OrchestrationReadModel = {
      ...base,
      threads: [
        {
          ...base.threads[0]!,
          modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5"),
          latestTurn: {
            turnId,
            state: "running" as const,
            requestedAt: isoAt(0),
            startedAt: isoAt(0),
            completedAt: null,
            assistantMessageId: null,
          },
          session: { ...base.threads[0]!.session!, activeTurnId: turnId },
          queuedFollowUps: [item1],
        },
      ],
    };

    const owner = createChatViewCallerOwner(context, mountChatView, {
      label: "live-account-queue",
      afterUnmount: () => worker.resetHandlers(),
    });
    await owner.run(async () => {
      await owner.mount({
        viewport: DEFAULT_VIEWPORT,
        snapshot,
        configureFixture: (fixture) => enableServerFollowUpQueueCapability(fixture),
        resolveRpc: (body) => {
          if (body._tag === ORCHESTRATION_WS_METHODS.setFollowUpEditHold) return null;
          if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
            return { sequence: snapshot.snapshotSequence + 1 };
          }
          return undefined;
        },
      });

      await owner.own("editor", () => waitForComposerEditor());
      await owner.own("controls", () => vi.waitFor(() => expect(editButton()).not.toBeNull()));
      editButton()!.click();

      await owner.own("ack", () =>
        vi.waitFor(() => {
          const holdReq = wsRequests.find(
            (req) => req._tag === ORCHESTRATION_WS_METHODS.setFollowUpEditHold,
          );
          expect(holdReq).toMatchObject({
            threadId: THREAD_ID,
            itemId: item1.id,
          });
        }),
      );

      await owner.own("editor", () =>
        expect.element(page.getByRole("button", { name: "Save to queue" })).toBeVisible(),
      );

      // Push a live remote enqueue while editing item 1: must NOT release edit hold or cancel edit mode.
      const priorWsRequestCount = wsRequests.length;
      rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
        kind: "event",
        event: {
          sequence: snapshot.snapshotSequence + 1,
          eventId: EventId.make("evt-sq-remote-enqueue"),
          aggregateKind: "thread",
          aggregateId: THREAD_ID,
          commandId: CommandId.make("cmd-remote-device-b"),
          causationEventId: null,
          correlationId: null,
          occurredAt: isoAt(2),
          metadata: {},
          type: "thread.follow-up-enqueued",
          payload: { threadId: THREAD_ID, item: item2 },
        },
      });

      await owner.own("canonical", () =>
        expect.element(page.getByText("2 messages queued", { exact: true })).toBeVisible(),
      );
      const releaseDuringEdit = wsRequests
        .slice(priorWsRequestCount)
        .filter((req) => req._tag === ORCHESTRATION_WS_METHODS.setFollowUpEditHold);
      expect(releaseDuringEdit).toEqual([]);
      await expect.element(page.getByRole("button", { name: "Save to queue" })).toBeVisible();

      await owner.own("draft", () =>
        page.getByTestId("composer-editor").fill("Updated prompt keeping image"),
      );
      await owner.own("controls", () =>
        page.getByRole("button", { name: "Save to queue" }).click(),
      );

      await owner.own("ack", () =>
        vi.waitFor(() => {
          const updateReq = wsRequests.find(
            (req) =>
              req._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              req.type === "thread.follow-up.update",
          );
          expect(updateReq).toMatchObject({
            type: "thread.follow-up.update",
            threadId: THREAD_ID,
            itemId: item1.id,
            expectedRevision: 1,
            promptText: "Updated prompt keeping image",
            attachments: [
              {
                type: "image",
                id: attachmentId,
                name: "kept.png",
                mimeType: "image/png",
                sizeBytes: TINY_PNG_BYTES.byteLength,
              },
            ],
          });
          expect(
            (updateReq?.attachments as Array<Record<string, unknown>>)?.[0],
          ).not.toHaveProperty("dataUrl");
          const releaseReq = wsRequests.find(
            (req) =>
              req._tag === ORCHESTRATION_WS_METHODS.setFollowUpEditHold && req.itemId === null,
          );
          expect(releaseReq).toMatchObject({
            threadId: THREAD_ID,
            itemId: null,
          });
        }),
      );
    });
  });

  it("supports paused queue Resume, item remove, and Clear commands", async (context) => {
    const base = createSnapshotForTargetUser({
      targetMessageId: MessageId.make("msg-user-pause"),
      targetText: "Stopped prompt",
      provider: "codex",
      sessionStatus: "ready",
      history: "essential",
    });
    const item1 = makeServerQueuedItem("sq-pause-1", 0, { promptText: "Paused item one" });
    const item2 = makeServerQueuedItem("sq-pause-2", 1, { promptText: "Paused item two" });
    const snapshot: OrchestrationReadModel = {
      ...base,
      threads: [
        {
          ...base.threads[0]!,
          modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5"),
          queuedFollowUps: [item1, item2],
          followUpQueuePaused: true,
        },
      ],
    };

    const owner = createChatViewCallerOwner(context, mountChatView, {
      label: "live-account-queue",
    });
    await owner.run(async () => {
      await owner.mount({
        viewport: DEFAULT_VIEWPORT,
        snapshot,
        configureFixture: (fixture) => enableServerFollowUpQueueCapability(fixture),
        resolveRpc: (body) =>
          body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand
            ? { sequence: snapshot.snapshotSequence + 1 }
            : undefined,
      });

      await owner.own("controls", async () => {
        expect(document.querySelector('[data-cafe-followup-queue-paused="true"]')).not.toBeNull();
        await page.getByRole("button", { name: "Resume", exact: true }).click();
      });
      await owner.own("ack", () =>
        vi.waitFor(() => {
          expect(
            wsRequests.some(
              (req) =>
                req._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                req.type === "thread.follow-up.resume" &&
                req.threadId === THREAD_ID,
            ),
          ).toBe(true);
        }),
      );

      await owner.own("controls", () =>
        page.getByRole("button", { name: "Remove queued message" }).first().click(),
      );
      await owner.own("ack", () =>
        vi.waitFor(() => {
          expect(
            wsRequests.some(
              (req) =>
                req._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                req.type === "thread.follow-up.remove" &&
                req.itemId === item1.id,
            ),
          ).toBe(true);
        }),
      );

      await owner.own("controls", () =>
        page.getByRole("button", { name: "Clear", exact: true }).click(),
      );
      await owner.own("ack", () =>
        vi.waitFor(() => {
          expect(
            wsRequests.some(
              (req) =>
                req._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                req.type === "thread.follow-up.clear" &&
                req.threadId === THREAD_ID,
            ),
          ).toBe(true);
        }),
      );
    });
  });

  it("migrates legacy localStorage queue items once and clears browser storage when serverFollowUpQueue is enabled", async (context) => {
    const turnId = TurnId.make("turn-legacy-migrate");
    const legacyId = "legacy-item-migrate-1";
    const base = createSnapshotForTargetUser({
      targetMessageId: MessageId.make("msg-user-migrate"),
      targetText: "Active turn",
      provider: "codex",
      sessionStatus: "running",
      history: "essential",
    });
    const baseThread = {
      ...base.threads[0]!,
      modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5"),
      latestTurn: {
        turnId,
        state: "running" as const,
        requestedAt: isoAt(0),
        startedAt: isoAt(0),
        completedAt: null,
        assistantMessageId: null,
      },
      session: { ...base.threads[0]!.session!, activeTurnId: turnId },
    };

    const persistence = createFollowUpQueuePersistence();
    const saved = await persistence.save(LOCAL_ENVIRONMENT_ID, [
      {
        id: legacyId,
        environmentId: LOCAL_ENVIRONMENT_ID,
        threadId: THREAD_ID,
        promptText: "Migrate me once",
        images: [],
        files: [],
        provider: ProviderDriverKind.make("codex"),
        model: "gpt-5",
        promptEffort: null,
        modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5"),
        runtimeMode: "full-access",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        queuedAt: NOW_ISO,
        blockedReason: null,
      },
    ]);
    expect(saved.ok).toBe(true);

    const owner = createChatViewCallerOwner(context, mountChatView, {
      label: "live-account-queue",
    });
    await owner.run(async () => {
      await owner.mount({
        viewport: DEFAULT_VIEWPORT,
        snapshot: { ...base, threads: [baseThread] },
        configureFixture: (fixture) => enableServerFollowUpQueueCapability(fixture),
        resolveRpc: (body) =>
          body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand
            ? { sequence: base.snapshotSequence + 1 }
            : undefined,
      });

      await owner.own("ack", () =>
        vi.waitFor(() => {
          const migrateReq = wsRequests.filter(
            (req) =>
              req._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              req.type === "thread.follow-up.enqueue",
          );
          expect(migrateReq).toHaveLength(1);
          expect(migrateReq[0]).toMatchObject({
            commandId: `migrate-follow-up:${LOCAL_ENVIRONMENT_ID}:${THREAD_ID}:${legacyId}`,
            itemId: legacyId,
            promptText: "Migrate me once",
          });
          const loaded = persistence.load(LOCAL_ENVIRONMENT_ID);
          expect(loaded.ok && loaded.value.pending).toEqual([]);
        }),
      );
    });
  });

  it("skips legacy localStorage migration and prunes browser storage when the item already exists on the server", async (context) => {
    const turnId = TurnId.make("turn-legacy-skip");
    const legacyId = "legacy-item-migrate-already";
    const base = createSnapshotForTargetUser({
      targetMessageId: MessageId.make("msg-user-migrate-skip"),
      targetText: "Active turn",
      provider: "codex",
      sessionStatus: "running",
      history: "essential",
    });
    const migratedServerItem = makeServerQueuedItem(legacyId, 0, {
      promptText: "Migrate me once",
    });
    const threadWithMigratedItem = {
      ...base.threads[0]!,
      modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5"),
      latestTurn: {
        turnId,
        state: "running" as const,
        requestedAt: isoAt(0),
        startedAt: isoAt(0),
        completedAt: null,
        assistantMessageId: null,
      },
      session: { ...base.threads[0]!.session!, activeTurnId: turnId },
      queuedFollowUps: [migratedServerItem],
    };

    const persistence = createFollowUpQueuePersistence();
    const saved = await persistence.save(LOCAL_ENVIRONMENT_ID, [
      {
        id: legacyId,
        environmentId: LOCAL_ENVIRONMENT_ID,
        threadId: THREAD_ID,
        promptText: "Migrate me once",
        images: [],
        files: [],
        provider: ProviderDriverKind.make("codex"),
        model: "gpt-5",
        promptEffort: null,
        modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5"),
        runtimeMode: "full-access",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        queuedAt: NOW_ISO,
        blockedReason: null,
      },
    ]);
    expect(saved.ok).toBe(true);

    const owner = createChatViewCallerOwner(context, mountChatView, {
      label: "live-account-queue",
    });
    await owner.run(async () => {
      await owner.mount({
        viewport: DEFAULT_VIEWPORT,
        snapshot: { ...base, threads: [threadWithMigratedItem] },
        configureFixture: (fixture) => enableServerFollowUpQueueCapability(fixture),
        resolveRpc: (body) =>
          body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand
            ? { sequence: base.snapshotSequence + 1 }
            : undefined,
      });

      await owner.own("editor", () => waitForComposerEditor());
      await owner.own("controls", () =>
        expect.element(page.getByText("1 message queued", { exact: true })).toBeVisible(),
      );
      await owner.own("canonical", () =>
        vi.waitFor(() => {
          const loaded = persistence.load(LOCAL_ENVIRONMENT_ID);
          expect(loaded.ok && loaded.value.pending).toEqual([]);
        }),
      );
      expect(
        wsRequests.filter(
          (req) =>
            req._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
            req.type === "thread.follow-up.enqueue",
        ),
      ).toEqual([]);
    });
  });
});
