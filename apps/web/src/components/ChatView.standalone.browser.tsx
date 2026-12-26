// This file owns only its feature journeys; the shared module owns fixture lifecycle.
import {
  registerChatViewBrowserHooks,
  chatViewFixture,
  THREAD_ID,
  PROJECT_ID,
  LOCAL_ENVIRONMENT_ID,
  THREAD_REF,
  UUID_ROUTE_RE,
  NOW_ISO,
  type TestFixture,
  rpcHarness,
  wsRequests,
  encodeServerConfig,
  DEFAULT_VIEWPORT,
  WIDE_FOOTER_VIEWPORT,
  isoAt,
  createSnapshotForTargetUser,
  addThreadToSnapshot,
  toShellThread,
  threadRefFor,
  draftIdFromPath,
  draftThreadIdFor,
  serverThreadPath,
  startPromotedServerThreadViaDomainEvent,
  createProjectlessSnapshot,
  SUBAGENT_RUNTIME_ID,
  waitForComposerText,
  waitForLayout,
  waitForElement,
  waitForComposerEditor,
  waitForSendButton,
  editButton,
  worker,
  findSessionRail,
  findComposerProviderModelPicker,
  waitForServerConfigToApply,
  mountChatView,
  createSnapshotWithActiveSubagent,
} from "./ChatViewBrowser.shared";
import { scopeThreadRef } from "@cafecode/client-runtime";
import {
  CheckpointRef,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EventId,
  FollowUpQueueItemId,
  MessageId,
  ORCHESTRATION_WS_METHODS,
  type OrchestrationQueuedFollowUp,
  type OrchestrationReadModel,
  type ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  WS_METHODS,
} from "@cafecode/contracts";
import { createModelCapabilities, createModelSelection } from "@cafecode/shared/model";
import { http, HttpResponse } from "msw";
import { describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { failBrowserWsRpc } from "../../test/wsRpcHarness";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { deskTabKey } from "../deskModel";
import { useDeskStore } from "../deskStore";
import { getServerConfig } from "../rpc/serverState";
import { selectThreadByRef, useStore } from "../store";
import { useUiStateStore } from "../uiStateStore";
import { createFollowUpQueuePersistence } from "./chat/followUpQueuePersistence";
import { createChatViewCallerOwner } from "./chatViewCallerOwner.test.fixture";

describe("ChatView full app (standalone)", () => {
  registerChatViewBrowserHooks();

  const waitForStandaloneComposerText = async (text: string) => {
    await vi.waitFor(
      () =>
        expect(
          document.querySelector('.desk-pane[data-active="true"] [data-testid="composer-editor"]')
            ?.textContent,
        ).toBe(text),
      { timeout: 8_000, interval: 16 },
    );
  };
  const newChatShortcut = () =>
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "n",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
  const configureStandaloneShortcut = (next: TestFixture) => {
    next.serverConfig = {
      ...next.serverConfig,
      keybindings: [
        {
          command: "chat.new",
          shortcut: {
            key: "n",
            modKey: false,
            ctrlKey: true,
            metaKey: false,
            altKey: false,
            shiftKey: false,
          },
        },
      ],
    };
  };

  describe("revert to message", () => {
    const TINY_PNG_BYTES = Uint8Array.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
      0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f,
      0x15, 0xc4, 0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00,
      0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49,
      0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
    ]);

    function makeServerQueueFixture(next: TestFixture) {
      next.serverConfig = {
        ...next.serverConfig,
        environment: {
          ...next.serverConfig.environment,
          capabilities: {
            ...next.serverConfig.environment.capabilities,
            serverFollowUpQueue: true,
          },
        },
        providers: next.serverConfig.providers.map((provider) => ({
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
          runtimeCapabilities: { liveSteer: "supported", threadGoals: "unsupported" },
        })),
      };
      next.welcome = {
        ...next.welcome,
        environment: {
          ...next.welcome.environment,
          capabilities: {
            ...next.welcome.environment.capabilities,
            serverFollowUpQueue: true,
          },
        },
      };
    }

    async function confirmRevertDialog() {
      const dialog = await waitForElement(
        () => document.querySelector<HTMLElement>('[role="dialog"]'),
        "Revert confirmation dialog did not appear",
      );
      expect(dialog.textContent).toContain("Revert conversation to this message?");
      expect(dialog.textContent).toContain(
        "This message will be moved back into your composer box",
      );
      const confirmBtn = await waitForElement(
        () =>
          Array.from(dialog.querySelectorAll<HTMLButtonElement>("button")).find(
            (button) => button.textContent?.trim() === "Confirm",
          ) ?? null,
        "Revert Confirm button not found",
      );
      confirmBtn.click();
    }

    function createRevertableSnapshot(options?: {
      projectId?: ProjectId | null;
      driver?: "codex" | "claudeAgent" | "grok" | "opencode" | "gemini" | "axiom";
      attachments?: OrchestrationReadModel["threads"][number]["messages"][number]["attachments"];
      queuedFollowUps?: OrchestrationQueuedFollowUp[];
      userMessageText?: string;
    }): {
      snapshot: OrchestrationReadModel;
      firstUserId: MessageId;
      secondUserId: MessageId;
      firstTurnId: TurnId;
    } {
      const driver = ProviderDriverKind.make(options?.driver ?? "codex");
      const instanceId = ProviderInstanceId.make(options?.driver ?? "codex");
      const firstUserId = MessageId.make("revert-user-1");
      const firstAssistantId = MessageId.make("revert-assistant-1");
      const secondUserId = MessageId.make("revert-user-2");
      const secondAssistantId = MessageId.make("revert-assistant-2");
      const firstTurnId = TurnId.make("revert-turn-1");
      const secondTurnId = TurnId.make("revert-turn-2");
      const base = createSnapshotForTargetUser({
        targetMessageId: secondUserId,
        targetText: options?.userMessageText ?? "Second prompt to edit",
        history: "essential",
      });
      const thread = base.threads[0]!;
      const model =
        driver === "claudeAgent"
          ? "claude-sonnet-4-6"
          : driver === "gemini"
            ? "gemini-2.5-pro"
            : "gpt-5";
      const snapshot: OrchestrationReadModel = {
        ...base,
        threads: [
          {
            ...thread,
            projectId: options?.projectId !== undefined ? options.projectId : null,
            branch: null,
            worktreePath: null,
            modelSelection: createModelSelection(instanceId, model),
            session: {
              ...thread.session!,
              providerName: driver,
              providerInstanceId: instanceId,
              status: "ready",
              activeTurnId: null,
            },
            latestTurn: {
              turnId: secondTurnId,
              state: "completed",
              requestedAt: isoAt(10),
              startedAt: isoAt(10),
              completedAt: isoAt(12),
              assistantMessageId: secondAssistantId,
            },
            ...(options?.queuedFollowUps ? { queuedFollowUps: options.queuedFollowUps } : {}),
            messages: [
              {
                id: firstUserId,
                role: "user",
                text: "First prompt",
                turnId: firstTurnId,
                streaming: false,
                createdAt: isoAt(1),
                updatedAt: isoAt(2),
              },
              {
                id: firstAssistantId,
                role: "assistant",
                text: "First reply",
                turnId: firstTurnId,
                streaming: false,
                createdAt: isoAt(3),
                updatedAt: isoAt(4),
              },
              {
                id: secondUserId,
                role: "user",
                text: options?.userMessageText ?? "Second prompt to edit",
                ...(options?.attachments ? { attachments: options.attachments } : {}),
                turnId: secondTurnId,
                streaming: false,
                createdAt: isoAt(5),
                updatedAt: isoAt(6),
              },
              {
                id: secondAssistantId,
                role: "assistant",
                text: "Second reply",
                turnId: secondTurnId,
                streaming: false,
                createdAt: isoAt(7),
                updatedAt: isoAt(8),
              },
            ],
            checkpoints: [
              {
                turnId: firstTurnId,
                checkpointTurnCount: 1,
                checkpointRef: CheckpointRef.make(`turn:${THREAD_ID}:1`),
                status: "ready",
                files: [],
                assistantMessageId: firstAssistantId,
                completedAt: isoAt(4),
              },
              {
                turnId: secondTurnId,
                checkpointTurnCount: 2,
                checkpointRef: CheckpointRef.make(`turn:${THREAD_ID}:2`),
                status: "ready",
                files: [],
                assistantMessageId: secondAssistantId,
                completedAt: isoAt(8),
              },
            ],
          },
        ],
      };
      return { snapshot, firstUserId, secondUserId, firstTurnId };
    }

    it.each(["codex", "claudeAgent", "grok", "opencode"] as const)(
      "shows revert control on standalone chats for supported provider %s",
      async (driver) => {
        const { snapshot } = createRevertableSnapshot({ projectId: null, driver });
        const mounted = await mountChatView({
          viewport: DEFAULT_VIEWPORT,
          snapshot,
          configureFixture: (next) => {
            next.serverConfig = {
              ...next.serverConfig,
              providers: [
                ...next.serverConfig.providers,
                {
                  ...next.serverConfig.providers[0]!,
                  driver: ProviderDriverKind.make(driver),
                  instanceId: ProviderInstanceId.make(driver),
                },
              ],
            };
          },
        });
        try {
          await vi.waitFor(() => {
            const buttons = document.querySelectorAll<HTMLButtonElement>(
              'button[title="Revert to this message"]',
            );
            expect(buttons.length).toBeGreaterThan(0);
          });
        } finally {
          await mounted.cleanup();
        }
      },
    );

    it("loads a scoped AstreaAI draft over the RPC transport and consumes it after turn acceptance", async () => {
      const { snapshot } = createRevertableSnapshot({ driver: "axiom" });
      const prompt = "private browser integration test";
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot,
        configureFixture: (next) => {
          makeServerQueueFixture(next);
          next.serverConfig = {
            ...next.serverConfig,
            providers: [
              ...next.serverConfig.providers,
              {
                ...next.serverConfig.providers[0]!,
                driver: ProviderDriverKind.make("axiom"),
                instanceId: ProviderInstanceId.make("axiom"),
                contentStorage: "astrea-native",
                contentScope: "synthetic-account",
              },
            ],
          };
        },
        resolveRpc: (body) => {
          if (body._tag === ORCHESTRATION_WS_METHODS.astreaDraft) {
            if (body.action === "load")
              return body.slot === "draft"
                ? { revision: 2, draft: { prompt, attachments: [] } }
                : { revision: 0, draft: null };
            return { revision: Number(body.revision) + 1, draft: body.draft ?? null };
          }
          if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) return { sequence: 12 };
        },
      });
      try {
        await waitForServerConfigToApply();
        await waitForStandaloneComposerText(prompt);
        expect(
          wsRequests.filter(
            (body) => body._tag === ORCHESTRATION_WS_METHODS.astreaDraft && body.action === "load",
          ),
        ).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              instanceId: "axiom",
              threadId: THREAD_ID,
              contentScope: "synthetic-account",
              slot: "draft",
            }),
          ]),
        );
        (await waitForSendButton()).click();
        await vi.waitFor(() =>
          expect(wsRequests.find((body) => body.type === "thread.turn.start")).toMatchObject({
            threadId: THREAD_ID,
            astreaContentScope: "synthetic-account",
            message: { text: prompt },
          }),
        );
        await vi.waitFor(() =>
          expect(
            wsRequests.find(
              (body) =>
                body._tag === ORCHESTRATION_WS_METHODS.astreaDraft && body.action === "delete",
            ),
          ).toMatchObject({
            instanceId: "axiom",
            threadId: THREAD_ID,
            contentScope: "synthetic-account",
            slot: "draft",
            revision: 2,
          }),
        );
        expect(Object.values(localStorage).join("")).not.toContain(prompt);
      } finally {
        await mounted.cleanup();
      }
    });

    it.each(["gemini", "axiom"] as const)(
      "hides revert control for unsupported provider %s",
      async (driver) => {
        const { snapshot } = createRevertableSnapshot({ projectId: PROJECT_ID, driver });
        const mounted = await mountChatView({
          viewport: DEFAULT_VIEWPORT,
          snapshot,
          configureFixture: (next) => {
            next.serverConfig = {
              ...next.serverConfig,
              providers: [
                ...next.serverConfig.providers,
                {
                  ...next.serverConfig.providers[0]!,
                  driver: ProviderDriverKind.make(driver),
                  instanceId: ProviderInstanceId.make(driver),
                },
              ],
            };
          },
        });
        try {
          if (driver === "axiom") {
            await expect.element(page.getByText(/Sign in and update AstreaAI/)).toBeVisible();
            expect(document.querySelector('[contenteditable="true"]')).toBeNull();
            expect(
              wsRequests.some((body) => body._tag === ORCHESTRATION_WS_METHODS.astreaDraft),
            ).toBe(false);
          } else await waitForComposerEditor();
          await vi.waitFor(() => {
            expect(
              selectThreadByRef(useStore.getState(), THREAD_REF)?.turnDiffSummaries,
            ).toHaveLength(2);
          });
          expect(document.querySelector('button[title="Revert to this message"]')).toBeNull();
        } finally {
          await mounted.cleanup();
        }
      },
    );

    it("loads reverted message text, pre-fetched image, and file attachment into the composer", async () => {
      worker.use(
        http.get("*/attachments/reverted-img-1", () => {
          return new HttpResponse(TINY_PNG_BYTES, {
            status: 200,
            headers: { "Content-Type": "image/png" },
          });
        }),
      );
      const { snapshot } = createRevertableSnapshot({
        projectId: null,
        driver: "claudeAgent",
        userMessageText: "Reverted message with files",
        attachments: [
          {
            type: "image",
            id: "reverted-img-1",
            name: "screenshot.png",
            mimeType: "image/png",
            sizeBytes: TINY_PNG_BYTES.byteLength,
          },
          {
            type: "file",
            id: `${THREAD_ID}-doc-1`,
            name: "spec.txt",
            mimeType: "text/plain",
            sizeBytes: 42,
          },
        ],
      });
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot,
        configureFixture: makeServerQueueFixture,
        resolveRpc: (body) =>
          body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand
            ? { sequence: snapshot.snapshotSequence + 1 }
            : undefined,
      });
      try {
        await vi.waitFor(() => {
          expect(
            document.querySelectorAll('button[title="Revert to this message"]').length,
          ).toBeGreaterThanOrEqual(2);
        });
        const revertButtons = document.querySelectorAll<HTMLButtonElement>(
          'button[title="Revert to this message"]',
        );
        revertButtons[revertButtons.length - 1]!.click();
        await confirmRevertDialog();

        const revertReq = await vi.waitFor(() => {
          const match = wsRequests.find(
            (req) =>
              req._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              req.type === "thread.checkpoint.revert",
          );
          expect(match).toBeDefined();
          return match!;
        });
        expect(revertReq).toMatchObject({
          type: "thread.checkpoint.revert",
          threadId: THREAD_ID,
          turnCount: 1,
        });

        // Composer should not be replaced until thread.reverted settles.
        expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt ?? "").toBe(
          "",
        );

        rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
          kind: "event",
          event: {
            sequence: snapshot.snapshotSequence + 1,
            eventId: EventId.make("evt-revert-ok-1"),
            aggregateKind: "thread",
            aggregateId: THREAD_ID,
            commandId: CommandId.make(String(revertReq.commandId)),
            causationEventId: null,
            correlationId: null,
            occurredAt: isoAt(15),
            metadata: {},
            type: "thread.reverted",
            payload: { threadId: THREAD_ID, turnCount: 1 },
          },
        });

        await waitForComposerText("Reverted message with files");
        await waitForStandaloneComposerText("Reverted message with files");
        await vi.waitFor(() => {
          const draft = useComposerDraftStore.getState().getComposerDraft(THREAD_REF);
          expect(draft?.prompt).toBe("Reverted message with files");
          expect(draft?.images).toHaveLength(1);
          expect(draft?.images[0]?.name).toBe("screenshot.png");
          expect(draft?.images[0]?.previewUrl).toMatch(/^blob:/);
          expect(draft?.images[0]?.persistedAttachmentId).toBeUndefined();
          expect(draft?.files).toHaveLength(1);
          expect(draft?.files[0]?.name).toBe("spec.txt");
          expect(draft?.files[0]?.status).toBe("ready");
        });
      } finally {
        worker.resetHandlers();
        await mounted.cleanup();
      }
    });

    it("stashes pre-existing composer draft into the paused follow-up queue on revert", async () => {
      const { snapshot } = createRevertableSnapshot({
        projectId: null,
        driver: "codex",
        userMessageText: "Older user message",
      });
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot,
        configureFixture: makeServerQueueFixture,
        resolveRpc: (body) =>
          body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand
            ? { sequence: snapshot.snapshotSequence + 1 }
            : undefined,
      });
      try {
        await waitForComposerEditor();
        await page.getByTestId("composer-editor").fill("Unsent new draft");
        await vi.waitFor(() => {
          expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt).toBe(
            "Unsent new draft",
          );
        });

        const revertButtons = await vi.waitFor(() => {
          const list = document.querySelectorAll<HTMLButtonElement>(
            'button[title="Revert to this message"]',
          );
          expect(list.length).toBeGreaterThanOrEqual(2);
          return list;
        });
        revertButtons[revertButtons.length - 1]!.click();
        await confirmRevertDialog();

        const revertReq = await vi.waitFor(() => {
          const match = wsRequests.find(
            (req) =>
              req._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              req.type === "thread.checkpoint.revert",
          );
          expect(match).toBeDefined();
          return match!;
        });

        rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
          kind: "event",
          event: {
            sequence: snapshot.snapshotSequence + 1,
            eventId: EventId.make("evt-revert-stash-1"),
            aggregateKind: "thread",
            aggregateId: THREAD_ID,
            commandId: CommandId.make(String(revertReq.commandId)),
            causationEventId: null,
            correlationId: null,
            occurredAt: isoAt(15),
            metadata: {},
            type: "thread.reverted",
            payload: { threadId: THREAD_ID, turnCount: 1 },
          },
        });

        const enqueueReq = await vi.waitFor(() => {
          const match = wsRequests.find(
            (req) =>
              req._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              req.type === "thread.follow-up.enqueue",
          );
          expect(match).toBeDefined();
          return match!;
        });
        expect(enqueueReq).toMatchObject({
          type: "thread.follow-up.enqueue",
          threadId: THREAD_ID,
          promptText: "Unsent new draft",
          pauseQueue: true,
        });

        await waitForComposerText("Older user message");
        await waitForStandaloneComposerText("Older user message");
      } finally {
        await mounted.cleanup();
      }
    });

    it("cancels active queue edit without deleting it, stashes backup draft paused, and restores reverted message", async () => {
      const queuedItem: OrchestrationQueuedFollowUp = {
        id: FollowUpQueueItemId.make("queued-keep-1"),
        sortOrder: 0,
        revision: 1,
        promptText: "Queued follow-up to preserve",
        attachments: [],
        modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5"),
        runtimeMode: "full-access",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        queuedAt: isoAt(9),
        updatedAt: isoAt(9),
        blockedCode: null,
        blockedReason: null,
      };
      const { snapshot } = createRevertableSnapshot({
        projectId: PROJECT_ID,
        driver: "codex",
        userMessageText: "Reverted over active queue edit",
        queuedFollowUps: [queuedItem],
      });
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot,
        configureFixture: makeServerQueueFixture,
        resolveRpc: (body) => {
          if (body._tag === ORCHESTRATION_WS_METHODS.setFollowUpEditHold) {
            return null;
          }
          if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
            return { sequence: snapshot.snapshotSequence + 1 };
          }
          return undefined;
        },
      });
      try {
        await waitForComposerEditor();
        await page.getByTestId("composer-editor").fill("Pre-edit unsent draft");
        await vi.waitFor(() => {
          expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt).toBe(
            "Pre-edit unsent draft",
          );
        });

        const editBtn = await waitForElement(editButton, "Edit queued message button not found");
        editBtn.click();
        await waitForComposerText("Queued follow-up to preserve");
        await vi.waitFor(() => {
          expect(
            useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.queueEditingItemId,
          ).toBe("queued-keep-1");
        });

        const revertButtons = await vi.waitFor(() => {
          const list = document.querySelectorAll<HTMLButtonElement>(
            'button[title="Revert to this message"]',
          );
          expect(list.length).toBeGreaterThanOrEqual(2);
          return list;
        });
        revertButtons[revertButtons.length - 1]!.click();
        await confirmRevertDialog();

        const revertReq = await vi.waitFor(() => {
          const match = wsRequests.find(
            (req) =>
              req._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              req.type === "thread.checkpoint.revert",
          );
          expect(match).toBeDefined();
          return match!;
        });

        rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
          kind: "event",
          event: {
            sequence: snapshot.snapshotSequence + 1,
            eventId: EventId.make("evt-revert-edit-cancel-1"),
            aggregateKind: "thread",
            aggregateId: THREAD_ID,
            commandId: CommandId.make(String(revertReq.commandId)),
            causationEventId: null,
            correlationId: null,
            occurredAt: isoAt(15),
            metadata: {},
            type: "thread.reverted",
            payload: { threadId: THREAD_ID, turnCount: 1 },
          },
        });

        const enqueueReq = await vi.waitFor(() => {
          const match = wsRequests.find(
            (req) =>
              req._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              req.type === "thread.follow-up.enqueue",
          );
          expect(match).toBeDefined();
          return match!;
        });
        expect(enqueueReq).toMatchObject({
          type: "thread.follow-up.enqueue",
          threadId: THREAD_ID,
          promptText: "Pre-edit unsent draft",
          pauseQueue: true,
        });
        // Must never delete or overwrite the queued item being edited.
        expect(
          wsRequests.some(
            (req) =>
              req._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              (req.type === "thread.follow-up.remove" || req.type === "thread.follow-up.update"),
          ),
        ).toBe(false);
        expect(
          wsRequests.some(
            (req) =>
              req._tag === ORCHESTRATION_WS_METHODS.setFollowUpEditHold && req.itemId === null,
          ),
        ).toBe(true);

        await waitForComposerText("Reverted over active queue edit");
        await waitForStandaloneComposerText("Reverted over active queue edit");
        expect(
          useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.queueEditingItemId,
        ).toBeUndefined();
      } finally {
        await mounted.cleanup();
      }
    });

    it("leaves composer and queue untouched and re-enables revert when revert fails", async () => {
      const { snapshot } = createRevertableSnapshot({
        projectId: null,
        driver: "codex",
        userMessageText: "Prompt that fails revert",
      });
      let failDispatch = false;
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot,
        configureFixture: makeServerQueueFixture,
        resolveRpc: (body) => {
          if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
            if (failDispatch) {
              return failBrowserWsRpc(new Error("RPC rejected"));
            }
            return { sequence: snapshot.snapshotSequence + 1 };
          }
          return undefined;
        },
      });
      try {
        await waitForComposerEditor();
        await page.getByTestId("composer-editor").fill("Draft preserved on error");

        const revertButtons = await vi.waitFor(() => {
          const list = document.querySelectorAll<HTMLButtonElement>(
            'button[title="Revert to this message"]',
          );
          expect(list.length).toBeGreaterThanOrEqual(2);
          return list;
        });
        const targetBtn = revertButtons[revertButtons.length - 1]!;
        targetBtn.click();
        await confirmRevertDialog();

        await vi.waitFor(() => {
          const match = wsRequests.find(
            (req) =>
              req._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              req.type === "thread.checkpoint.revert",
          );
          expect(match).toBeDefined();
        });

        // 1. Async server failure via checkpoint.revert.failed activity
        rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
          kind: "event",
          event: {
            sequence: snapshot.snapshotSequence + 1,
            eventId: EventId.make("evt-revert-fail-1"),
            aggregateKind: "thread",
            aggregateId: THREAD_ID,
            commandId: null,
            causationEventId: null,
            correlationId: null,
            occurredAt: isoAt(15),
            metadata: {},
            type: "thread.activity-appended",
            payload: {
              threadId: THREAD_ID,
              activity: {
                id: EventId.make("act-revert-fail-1"),
                tone: "error",
                kind: "checkpoint.revert.failed",
                summary: "Checkpoint revert failed",
                payload: { turnCount: 1, detail: "Native rewind failed" },
                turnId: null,
                createdAt: isoAt(15),
              },
            },
          },
        });

        await vi.waitFor(() => {
          expect(selectThreadByRef(useStore.getState(), THREAD_REF)?.error).toBe(
            "Native rewind failed",
          );
          expect(targetBtn.disabled).toBe(false);
        });
        expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt).toBe(
          "Draft preserved on error",
        );
        expect(
          wsRequests.some(
            (req) =>
              req._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              req.type === "thread.follow-up.enqueue",
          ),
        ).toBe(false);

        // 2. Rejected dispatchCommand also resets state and keeps composer intact
        failDispatch = true;
        targetBtn.click();
        await confirmRevertDialog();
        await vi.waitFor(() => {
          expect(selectThreadByRef(useStore.getState(), THREAD_REF)?.error).toBe(
            "Failed to revert messages.",
          );
          expect(targetBtn.disabled).toBe(false);
        });
        expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt).toBe(
          "Draft preserved on error",
        );
      } finally {
        await mounted.cleanup();
      }
    });
  });

  describe("live account subagent defaults", () => {
    const account = ProviderInstanceId.make("codex");
    const peer = ProviderInstanceId.make("codex-live-peer");
    function configureLiveDefaults(next: TestFixture) {
      const own = next.serverConfig.providers.find((provider) => provider.instanceId === account)!;
      next.serverConfig = {
        ...next.serverConfig,
        providers: [
          ...next.serverConfig.providers,
          { ...own, instanceId: peer, displayName: "Live peer account" },
        ].map((provider) => ({
          ...provider,
          runtimeCapabilities: {
            liveSteer: "unsupported",
            threadGoals: "unsupported",
            ...provider.runtimeCapabilities,
            subagentConcurrency: true,
          },
        })),
        settings: {
          ...next.serverConfig.settings,
          providerInstances: {
            ...next.serverConfig.settings.providerInstances,
            [account]: {
              driver: ProviderDriverKind.make("codex"),
              defaultMaxConcurrentSubagents: 12,
            },
            [peer]: {
              driver: ProviderDriverKind.make("codex"),
              defaultMaxConcurrentSubagents: 64,
            },
          },
        },
      };
    }
    function policySnapshot(override: number | undefined, configured: number) {
      const base = createSnapshotForTargetUser({
        targetMessageId: MessageId.make("live-account-policy"),
        targetText: "Existing chat uses account policy",
        history: "essential",
      });
      return {
        ...base,
        threads: base.threads.map((thread) => ({
          ...thread,
          subagentLimits: override === undefined ? {} : { codex: override },
          session: thread.session
            ? {
                ...thread.session,
                providerInstanceId: account,
                maxConcurrentSubagents: configured,
              }
            : null,
        })),
      };
    }
    function continuationSnapshot(running: boolean) {
      const original = running ? createSnapshotWithActiveSubagent() : policySnapshot(undefined, 12);
      return {
        ...original,
        threads: original.threads.map((thread) => ({
          ...thread,
          subagentLimits: {},
          session: thread.session
            ? {
                ...thread.session,
                providerInstanceId: account,
                maxConcurrentSubagents: 12,
                subagentRuntimeId: SUBAGENT_RUNTIME_ID,
              }
            : null,
        })),
      };
    }
    function configureExistingContinuation(next: TestFixture) {
      configureLiveDefaults(next);
      next.serverConfig = {
        ...next.serverConfig,
        keybindings: [
          {
            command: "composer.steer",
            shortcut: {
              key: "enter",
              modKey: false,
              ctrlKey: true,
              metaKey: false,
              altKey: false,
              shiftKey: false,
            },
          },
        ],
        providers: next.serverConfig.providers.map((provider) =>
          provider.instanceId === account
            ? {
                ...provider,
                // Bind the fixture's exact saved model/options explicitly;
                // fallback catalogues evolve independently of this policy.
                models: [
                  {
                    slug: "gpt-5",
                    name: "GPT-5",
                    isCustom: false,
                    capabilities: createModelCapabilities({ optionDescriptors: [] }),
                  },
                ],
                runtimeCapabilities: {
                  threadGoals: "unsupported",
                  ...provider.runtimeCapabilities,
                  liveSteer: "supported",
                  subagentConcurrency: false,
                  subagentPolicyContinuation: true,
                },
              }
            : provider,
        ),
      };
    }
    it("sends without clearing saved policy when runtime limit support is unconfirmed", async () => {
      const mounted = await mountChatView({
        viewport: WIDE_FOOTER_VIEWPORT,
        snapshot: continuationSnapshot(false),
        configureFixture: (next) => {
          configureExistingContinuation(next);
          next.serverConfig = {
            ...next.serverConfig,
            providers: next.serverConfig.providers.map((provider) =>
              provider.instanceId === account
                ? {
                    ...provider,
                    runtimeCapabilities: {
                      liveSteer: "supported",
                      threadGoals: "unsupported",
                      subagentConcurrency: false,
                    },
                  }
                : provider,
            ),
          };
        },
        resolveRpc: (body) =>
          body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand ? { sequence: 2 } : undefined,
      });
      const prompt = "Continue without clearing the saved subagent policy";
      try {
        await waitForServerConfigToApply();
        useComposerDraftStore.getState().setPrompt(THREAD_REF, prompt);
        await vi.waitFor(() =>
          expect(document.querySelector('[contenteditable="true"]')?.textContent).toContain(prompt),
        );
        (await waitForSendButton()).click();
        await vi.waitFor(() =>
          expect(wsRequests.filter((body) => body.type === "thread.turn.start")).toHaveLength(1),
        );
        expect(wsRequests.find((body) => body.type === "thread.turn.start")).toMatchObject({
          threadId: THREAD_ID,
          message: { text: prompt, attachments: [] },
        });
        expect(selectThreadByRef(useStore.getState(), THREAD_REF)?.subagentLimits).toEqual({});
        expect(
          getServerConfig()?.settings.providerInstances[account]?.defaultMaxConcurrentSubagents,
        ).toBe(12);
      } finally {
        await mounted.cleanup();
      }
    });
    it("keeps deferred steer attachment bytes and saved policy when continuation support becomes unconfirmed", async (context) => {
      const originalRead = FileReader.prototype.readAsDataURL;
      const prepared: { reader: FileReader; blob: Blob }[] = [];
      const nativeReads = new Set<{ reader: FileReader; done: Promise<void> }>();
      let restoreReadSpy: (() => void) | undefined;
      let restorePersistenceSpy: (() => void) | undefined;
      let retirePersistenceRead: () => void = () => undefined;
      let retiringReads = false;
      const startNativeReader = (reader: FileReader, blob: Blob) => {
        let resolveDone!: () => void;
        const done = new Promise<void>((resolve) => {
          resolveDone = resolve;
        });
        const observed = { reader, done };
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          reader.removeEventListener("loadend", finish);
          nativeReads.delete(observed);
          resolveDone();
        };
        // Own only the original native read's terminal event. This receipt
        // never substitutes image bytes or the production persistence result.
        reader.addEventListener("loadend", finish, { once: true });
        nativeReads.add(observed);
        try {
          originalRead.call(reader, blob);
        } catch (failure) {
          finish();
          throw failure;
        }
      };
      const releaseReaders = () => {
        caller.assertActive();
        for (const { reader, blob } of prepared.splice(0)) startNativeReader(reader, blob);
      };
      const retireReaders = () => {
        retiringReads = true;
        retirePersistenceRead();
        // A held call has not acquired native IO. Discard it on retirement
        // rather than starting submission reads after the UI has unmounted.
        prepared.length = 0;
        const failures: unknown[] = [];
        for (const { reader } of nativeReads) {
          try {
            if (reader.readyState === FileReader.LOADING) reader.abort();
          } catch (failure) {
            failures.push(failure);
          }
        }
        if (failures.length === 1) throw failures[0];
        if (failures.length > 1)
          throw new AggregateError(failures, "Synthetic image-reader retirement failed.");
      };
      const caller = createChatViewCallerOwner(context, mountChatView, {
        label: "continuation-preparation",
        beforeDrain: retireReaders,
        afterUnmount: async () => {
          try {
            // Drain only already-issued original reads before restoring the
            // shared prototype; the retirement fence forbids new admission.
            while (nativeReads.size > 0)
              await Promise.allSettled([...nativeReads].map(({ done }) => done));
          } finally {
            restorePersistenceSpy?.();
            restorePersistenceSpy = undefined;
            restoreReadSpy?.();
            restoreReadSpy = undefined;
          }
        },
      });
      await caller.mount({
        viewport: WIDE_FOOTER_VIEWPORT,
        snapshot: continuationSnapshot(true),
        configureFixture: configureExistingContinuation,
        resolveRpc: (body) =>
          body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand ? { sequence: 2 } : undefined,
      });
      const prompt = "Preserve this exact continuation-race draft";
      try {
        await caller.own("config", () => waitForServerConfigToApply());
        useComposerDraftStore.getState().setPrompt(THREAD_REF, prompt);
        await caller.own("prompt", () =>
          vi.waitFor(() =>
            expect(document.querySelector('[contenteditable="true"]')?.textContent).toContain(
              prompt,
            ),
          ),
        );
        const imageFile = new File(["x"], "draft.png", { type: "image/png" });
        let resolvePersistenceRead!: () => void;
        let rejectPersistenceRead!: (error: Error) => void;
        const persistenceRead = new Promise<void>((resolve, reject) => {
          resolvePersistenceRead = resolve;
          rejectPersistenceRead = reject;
        });
        // Setup/timeout cleanup can retire this receipt before its await;
        // retain rejection for that await without an unhandled tail.
        void persistenceRead.catch(() => undefined);
        let persistenceStarted = false;
        let persistenceSettled = false;
        let detachPersistenceRead: () => void = () => undefined;
        retirePersistenceRead = () => {
          detachPersistenceRead();
          if (persistenceSettled) return;
          persistenceSettled = true;
          rejectPersistenceRead(new Error("The exact fixture image read was retired."));
        };
        const persistenceSpy = vi
          .spyOn(FileReader.prototype, "readAsDataURL")
          .mockImplementation(function (this: FileReader, blob: Blob) {
            if (retiringReads) throw new Error("The exact continuation image read was retired.");
            caller.assertActive();
            if (blob === imageFile && !persistenceStarted) {
              persistenceStarted = true;
              const reader = this;
              const complete = () => {
                if (persistenceSettled) return;
                persistenceSettled = true;
                detachPersistenceRead();
                if (typeof reader.result === "string") resolvePersistenceRead();
                else
                  rejectPersistenceRead(
                    new Error("The exact fixture image read returned no data."),
                  );
              };
              const fail = () => {
                if (persistenceSettled) return;
                persistenceSettled = true;
                detachPersistenceRead();
                rejectPersistenceRead(
                  new Error("The exact fixture image read failed or was aborted."),
                );
              };
              detachPersistenceRead = () => {
                reader.removeEventListener("load", complete);
                reader.removeEventListener("error", fail);
                reader.removeEventListener("abort", fail);
              };
              reader.addEventListener("load", complete, { once: true });
              reader.addEventListener("error", fail, { once: true });
              reader.addEventListener("abort", fail, { once: true });
            }
            // Observe the real effect-owned native read; do not replace its
            // result, force storage, or borrow a later submission read.
            try {
              startNativeReader(this, blob);
            } catch (error) {
              if (blob === imageFile && !persistenceSettled) {
                persistenceSettled = true;
                detachPersistenceRead();
                rejectPersistenceRead(new Error("The exact fixture image read could not start."));
              }
              throw error;
            }
          });
        restorePersistenceSpy = () => persistenceSpy.mockRestore();
        useComposerDraftStore.getState().addImages(THREAD_REF, [
          {
            id: "continuation-race-image",
            type: "image",
            name: "draft.png",
            mimeType: "image/png",
            sizeBytes: 1,
            previewUrl: "data:image/png;base64,eA==",
            file: imageFile,
          },
        ]);
        await caller.own("attachments", () => persistenceRead);
        restorePersistenceSpy();
        restorePersistenceSpy = undefined;
        // The original state observer now starts after the exact native
        // persistence read, not before the image effect's React admission.
        await caller.own("attachments", () =>
          vi.waitFor(() =>
            expect(
              useComposerDraftStore
                .getState()
                .getComposerDraft(THREAD_REF)
                ?.persistedAttachments.map((image) => image.id),
            ).toEqual(["continuation-race-image"]),
          ),
        );
        const readSpy = vi
          .spyOn(FileReader.prototype, "readAsDataURL")
          .mockImplementation(function (this: FileReader, blob: Blob) {
            if (retiringReads) throw new Error("The exact continuation image read was retired.");
            caller.assertActive();
            prepared.push({ reader: this, blob });
          });
        restoreReadSpy = () => readSpy.mockRestore();
        const editor = await caller.own("editor", () => waitForComposerEditor());
        caller.assertActive();
        editor.focus();
        await caller.own("steer", () => userEvent.keyboard("{Control>}{Enter}{/Control}"));
        await caller.own("attachments", () => vi.waitFor(() => expect(prepared).toHaveLength(1)));
        // Optional support changes while the original image read is held.
        // The server still owns actual policy admission; this observation
        // must neither consume different bytes nor block the user's send.
        chatViewFixture.fixture.serverConfig = {
          ...chatViewFixture.fixture.serverConfig,
          providers: chatViewFixture.fixture.serverConfig.providers.map((provider) =>
            provider.instanceId === account
              ? {
                  ...provider,
                  runtimeCapabilities: {
                    ...provider.runtimeCapabilities!,
                    subagentPolicyContinuation: false,
                  },
                }
              : provider,
          ),
        };
        rpcHarness.emitStreamValue(WS_METHODS.subscribeServerConfig, {
          version: 1,
          type: "snapshot",
          config: encodeServerConfig(chatViewFixture.fixture.serverConfig),
        });
        await caller.own("config", () =>
          vi.waitFor(() =>
            expect(
              getServerConfig()?.providers.find((provider) => provider.instanceId === account)
                ?.runtimeCapabilities?.subagentPolicyContinuation,
            ).toBe(false),
          ),
        );
        releaseReaders();
        await caller.own("receipt", () =>
          vi.waitFor(() =>
            expect(wsRequests.filter((body) => body.type === "thread.turn.steer")).toHaveLength(1),
          ),
        );
        expect(wsRequests.find((body) => body.type === "thread.turn.steer")).toMatchObject({
          threadId: THREAD_ID,
          message: {
            text: prompt,
            attachments: [
              {
                type: "image",
                name: "draft.png",
                mimeType: "image/png",
                sizeBytes: 1,
                dataUrl: "data:image/png;base64,eA==",
              },
            ],
          },
        });
        expect(
          wsRequests.filter(
            (body) => body.type === "thread.turn.start" || body.type === "thread.turn.steer",
          ),
        ).toHaveLength(1);
        expect(selectThreadByRef(useStore.getState(), THREAD_REF)?.subagentLimits).toEqual({});
        expect(
          selectThreadByRef(useStore.getState(), THREAD_REF)?.session?.maxConcurrentSubagents,
        ).toBe(12);
        const persisted = createFollowUpQueuePersistence().load(LOCAL_ENVIRONMENT_ID);
        expect(persisted.ok).toBe(true);
        if (persisted.ok) expect(persisted.value.claimed).toHaveLength(0);
      } finally {
        await caller.cleanup();
      }
    });
    it("routes legacy-owner steer by chat without transmitting an unsent picker account as authority", async () => {
      const original = createSnapshotForTargetUser({
        targetMessageId: MessageId.make("legacy-steer-owner"),
        targetText: "Legacy session owner fixture",
        history: "essential",
        sessionStatus: "running",
      });
      const activeTurnId = "legacy-steer-owner-active-turn" as TurnId;
      // Deliberately retain the older snapshot shape without instance ID.
      // The canonical chat account and newly selected peer both advertise
      // support, but neither proves which process receives native steer.
      const base = {
        ...original,
        threads: original.threads.map((thread) => ({
          ...thread,
          subagentLimits: {},
          latestTurn: {
            turnId: activeTurnId,
            state: "running" as const,
            requestedAt: isoAt(1000),
            startedAt: isoAt(1001),
            completedAt: null,
            assistantMessageId: null,
          },
          session: thread.session
            ? { ...thread.session, maxConcurrentSubagents: 12, activeTurnId }
            : null,
        })),
      };
      const mounted = await mountChatView({
        viewport: WIDE_FOOTER_VIEWPORT,
        snapshot: base,
        configureFixture: (next) => {
          configureLiveDefaults(next);
          next.serverConfig = {
            ...next.serverConfig,
            keybindings: [
              {
                command: "composer.steer",
                shortcut: {
                  key: "enter",
                  modKey: false,
                  ctrlKey: true,
                  metaKey: false,
                  altKey: false,
                  shiftKey: false,
                },
              },
            ],
            providers: next.serverConfig.providers.map((provider) => ({
              ...provider,
              runtimeCapabilities: {
                threadGoals: "unsupported",
                ...provider.runtimeCapabilities,
                liveSteer: "supported",
              },
            })),
          };
        },
        resolveRpc: (body) =>
          body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand ? { sequence: 2 } : undefined,
      });
      const prompt = "Preserve my unsent owner-bound steer";
      try {
        await waitForServerConfigToApply();
        useComposerDraftStore
          .getState()
          .setModelSelection(THREAD_REF, createModelSelection(peer, "gpt-5"));
        useComposerDraftStore.getState().setPrompt(THREAD_REF, prompt);
        await vi.waitFor(() =>
          expect(
            useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.activeProvider,
          ).toBe(peer),
        );
        await vi.waitFor(() =>
          expect(document.querySelector('[contenteditable="true"]')?.textContent).toContain(prompt),
        );
        (await waitForComposerEditor()).focus();
        await userEvent.keyboard("{Control>}{Enter}{/Control}");
        await vi.waitFor(() =>
          expect(wsRequests.filter((body) => body.type === "thread.turn.steer")).toHaveLength(1),
        );
        const submitted = wsRequests.find((body) => body.type === "thread.turn.steer")!;
        expect(submitted).toMatchObject({
          threadId: THREAD_ID,
          message: { text: prompt, attachments: [] },
        });
        expect(submitted).not.toHaveProperty("modelSelection");
        expect(submitted).not.toHaveProperty("providerInstanceId");
        expect(submitted).not.toHaveProperty("subagentLimits");
        expect(wsRequests.some((body) => body.type === "thread.turn.start")).toBe(false);
        expect(selectThreadByRef(useStore.getState(), THREAD_REF)?.subagentLimits).toEqual({});
        const persisted = createFollowUpQueuePersistence().load(LOCAL_ENVIRONMENT_ID);
        expect(persisted.ok).toBe(true);
        if (persisted.ok) expect(persisted.value.claimed).toHaveLength(0);
      } finally {
        await mounted.cleanup();
      }
    });
    it("uses the retained session account consistently in the rail, editor and send when durable selection is disabled", async (context) => {
      const owner = createChatViewCallerOwner(context, mountChatView, {
        label: "live-account-preparation",
      });
      await owner.run(async () => {
        const original = policySnapshot(undefined, 12);
        const base = {
          ...original,
          threads: original.threads.map((thread) => ({
            ...thread,
            modelSelection: createModelSelection(peer, "gpt-5"),
          })),
        };
        await owner.mount({
          viewport: WIDE_FOOTER_VIEWPORT,
          snapshot: base,
          configureFixture: (next) => {
            configureLiveDefaults(next);
            next.serverConfig = {
              ...next.serverConfig,
              providers: next.serverConfig.providers.map((provider) =>
                provider.instanceId === peer ? { ...provider, enabled: false } : provider,
              ),
            };
          },
          resolveRpc: (body) =>
            body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand ? { sequence: 2 } : undefined,
        });
        await owner.own("config", () => waitForServerConfigToApply());
        owner.assertActive();
        useComposerDraftStore
          .getState()
          .setModelSelection(THREAD_REF, createModelSelection(peer, "gpt-5"));
        await owner.own("draft", () =>
          vi.waitFor(() =>
            expect(
              useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.activeProvider,
            ).toBe(peer),
          ),
        );
        owner.assertActive();
        useUiStateStore.getState().setSessionRailDocked(true);
        await owner.own("rail", () =>
          vi.waitFor(() => {
            expect(findSessionRail()?.textContent).toContain("Subagent limit: 12");
            expect(findSessionRail()?.textContent).not.toContain("64");
            expect(findSessionRail()?.textContent).not.toContain("→");
          }),
        );
        await owner.own("controls", () =>
          page.getByRole("button", { name: "More composer controls", exact: true }).click(),
        );
        await owner.own("editor", () =>
          page.getByRole("menuitem", { name: "Subagent limit…", exact: true }).click(),
        );
        const dialog = page.getByRole("dialog", { name: "Subagent limit", exact: true });
        await owner.own("editor", () => expect.element(dialog).toBeVisible());
        expect(dialog.element().textContent).toContain("Subagent limit: 12");
        expect(dialog.element().textContent).not.toContain("Subagent limit: 64");
        await owner.own("close", () =>
          page.getByRole("button", { name: "Close", exact: true }).click(),
        );
        await owner.own("closed", () => expect.element(dialog).not.toBeInTheDocument());
        const prompt = "Send with the exact retained session account";
        owner.assertActive();
        useComposerDraftStore.getState().setPrompt(THREAD_REF, prompt);
        await owner.own("prompt", () =>
          vi.waitFor(() =>
            expect(document.querySelector('[contenteditable="true"]')?.textContent).toContain(
              prompt,
            ),
          ),
        );
        const sendButton = await owner.own("send-target", () => waitForSendButton());
        owner.assertActive();
        owner.mark("send");
        sendButton.click();
        await owner.own("request", () =>
          vi.waitFor(() =>
            expect(wsRequests.find((body) => body.type === "thread.turn.start")).toMatchObject({
              threadId: THREAD_ID,
              modelSelection: { instanceId: account },
              message: { text: prompt },
            }),
          ),
        );
        const start = wsRequests.find((body) => body.type === "thread.turn.start");
        expect(start?.subagentLimits).not.toMatchObject({ codex: 12 });
        expect(start?.subagentLimits).not.toMatchObject({ codex: 64 });
      });
    });
  });

  describe("Codex context-window ownership", () => {
    const account = ProviderInstanceId.make("codex");
    const peer = ProviderInstanceId.make("codex-context-peer");
    function contextSnapshot(
      requested: number | null = 500_000,
      configured: number | null = 500_000,
    ) {
      const base = createSnapshotForTargetUser({
        targetMessageId: MessageId.make("context-ownership"),
        targetText: "Synthetic context history",
        history: "essential",
      });
      return {
        ...base,
        threads: base.threads.map((thread) => ({
          ...thread,
          codexContextWindowOverride: requested,
          session: thread.session
            ? {
                ...thread.session,
                providerInstanceId: account,
                codexContextWindowOverride: configured,
                // This existing synthetic snapshot represents a successful
                // paired opening; a separate regression below removes proof.
                codexAutoCompactTokenLimit: configured,
              }
            : null,
        })),
      };
    }
    function configureContext(next: TestFixture) {
      const baseProvider = next.serverConfig.providers.find(
        (provider) => provider.instanceId === account,
      )!;
      next.serverConfig = {
        ...next.serverConfig,
        providers: [
          ...next.serverConfig.providers,
          { ...baseProvider, instanceId: peer, displayName: "Context peer" },
        ].map((provider) => ({
          ...provider,
          runtimeCapabilities: {
            liveSteer: "unsupported",
            threadGoals: "unsupported",
            ...provider.runtimeCapabilities,
            codexContextWindow: true,
            codexContextCompaction: true,
          },
          models: [
            {
              slug: "gpt-5",
              name: "Fixture GPT5",
              isCustom: false,
              capabilities: createModelCapabilities({ optionDescriptors: [] }),
            },
            {
              slug: "gpt-5.6-sol",
              name: "Fixture Sol",
              isCustom: false,
              capabilities: createModelCapabilities({ optionDescriptors: [] }),
            },
          ],
        })),
        settings: {
          ...next.serverConfig.settings,
          providerInstances: {
            ...next.serverConfig.settings.providerInstances,
            [account]: {
              driver: ProviderDriverKind.make("codex"),
              defaultModel: "gpt-5",
              defaultCodexContextWindowOverride: 600_000,
            },
            [peer]: {
              driver: ProviderDriverKind.make("codex"),
              defaultModel: "gpt-5",
              defaultCodexContextWindowOverride: 900_000,
            },
          },
        },
      };
    }
    function publishContext(
      requested: number | null,
      configured: number | null = 500_000,
      sequence = chatViewFixture.fixture.snapshot.snapshotSequence + 1,
    ) {
      const thread = {
        ...chatViewFixture.fixture.snapshot.threads[0]!,
        codexContextWindowOverride: requested,
        session: chatViewFixture.fixture.snapshot.threads[0]!.session
          ? {
              ...chatViewFixture.fixture.snapshot.threads[0]!.session!,
              codexContextWindowOverride: configured,
              codexAutoCompactTokenLimit: configured,
            }
          : null,
      };
      chatViewFixture.fixture.snapshot = {
        ...chatViewFixture.fixture.snapshot,
        snapshotSequence: sequence,
        threads: [thread],
      };
      rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
        kind: "snapshot",
        snapshot: { snapshotSequence: sequence, thread },
      });
    }
    async function openContextEditor() {
      await page.getByRole("button", { name: "More composer controls", exact: true }).click();
      await page.getByRole("menuitem", { name: "Context window…", exact: true }).click();
      await expect
        .element(page.getByRole("dialog", { name: "Context window", exact: true }))
        .toBeVisible();
    }
    const contextInput = () =>
      page.getByRole("spinbutton", { name: "Context window (tokens)", exact: true });

    it("binds metadata ACK to this context field, never another chat or omission, and leaves next sends canonical", async () => {
      const mounted = await mountChatView({
        viewport: WIDE_FOOTER_VIEWPORT,
        snapshot: contextSnapshot(),
        configureFixture: configureContext,
        resolveRpc: (body) =>
          body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand ? { sequence: 3 } : undefined,
      });
      try {
        await waitForServerConfigToApply();
        useUiStateStore.getState().setSessionRailDocked(true);
        await page.getByRole("button", { name: "More composer controls", exact: true }).click();
        const controls = page.getByRole("menu");
        await expect.element(controls).toBeVisible();
        await expect
          .element(controls.getByRole("menuitem", { name: "Subagent limit…", exact: true }))
          .toBeVisible();
        await expect
          .element(controls.getByRole("menuitem", { name: "Context window…", exact: true }))
          .toBeVisible();
        await page.getByRole("menuitem", { name: "Context window…", exact: true }).click();
        await contextInput().fill("1000000");
        await page.getByRole("button", { name: "Save", exact: true }).click();
        await vi.waitFor(() =>
          expect(
            useComposerDraftStore.getState().getComposerDraft(THREAD_REF)
              ?.codexContextWindowOverride,
          ).toBe(1_000_000),
        );
        const saved = wsRequests.find((body) => body.type === "thread.meta.update")!;
        expect(saved).toMatchObject({
          threadId: THREAD_ID,
          codexContextWindowOverride: 1_000_000,
        });
        expect(saved).not.toHaveProperty("subagentLimits");
        rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
          kind: "event",
          event: {
            type: "thread.meta-updated",
            sequence: 4,
            eventId: EventId.make("context-omission"),
            aggregateKind: "thread",
            aggregateId: THREAD_ID,
            occurredAt: NOW_ISO,
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            payload: {
              threadId: THREAD_ID,
              title: "Context omission title",
              updatedAt: NOW_ISO,
              subagentLimits: { codex: 5 },
            },
          },
        });
        const unrelated = addThreadToSnapshot(
          chatViewFixture.fixture.snapshot,
          ThreadId.make("other-context-chat"),
        ).threads[1]!;
        rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeShell, {
          kind: "thread-upserted",
          sequence: 5,
          thread: { ...toShellThread(unrelated), codexContextWindowOverride: 800_000 },
        });
        await vi.waitFor(() =>
          expect(selectThreadByRef(useStore.getState(), THREAD_REF)?.title).toBe(
            "Context omission title",
          ),
        );
        expect(
          useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.codexContextWindowOverride,
        ).toBe(1_000_000);
        expect(
          useStore.getState().environmentStateById[LOCAL_ENVIRONMENT_ID]
            ?.codexContextPolicySequenceByThreadId?.[THREAD_ID],
        ).toBe(1);
        publishContext(900_000, 500_000, 6);
        await vi.waitFor(() =>
          expect(
            useComposerDraftStore.getState().getComposerDraft(THREAD_REF)
              ?.codexContextWindowOverride,
          ).toBeUndefined(),
        );
        useComposerDraftStore.getState().setPrompt(THREAD_REF, "Use durable context intent");
        (await waitForSendButton()).click();
        await vi.waitFor(() =>
          expect(wsRequests.some((body) => body.type === "thread.turn.start")).toBe(true),
        );
        expect(wsRequests.find((body) => body.type === "thread.turn.start")).not.toHaveProperty(
          "codexContextWindowOverride",
        );
        expect(selectThreadByRef(useStore.getState(), THREAD_REF)?.codexContextWindowOverride).toBe(
          900_000,
        );
        expect(wsRequests.some((body) => body.type === "thread.session.stop")).toBe(false);
      } finally {
        await mounted.cleanup();
      }
    });

    it("captures only a local chat's explicit context choice in first-send bootstrap without seeding account or future drafts", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createProjectlessSnapshot(),
        initialPath: "/",
        configureFixture: (next) => {
          configureContext(next);
          configureStandaloneShortcut(next);
        },
        resolveRpc: (body) =>
          body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand ? { sequence: 2 } : undefined,
      });
      try {
        newChatShortcut();
        await vi.waitFor(() =>
          expect(mounted.router.state.location.pathname).toMatch(UUID_ROUTE_RE),
        );
        const draftId = draftIdFromPath(mounted.router.state.location.pathname);
        expect(
          useComposerDraftStore.getState().getComposerDraft(draftId)?.codexContextWindowOverride,
        ).toBeUndefined();
        await openContextEditor();
        await expect.element(contextInput()).toHaveValue(null);
        await contextInput().fill("1000000");
        await page.getByRole("button", { name: "Save", exact: true }).click();
        expect(wsRequests.some((body) => body.type === "thread.meta.update")).toBe(false);
        expect(
          useComposerDraftStore.getState().getComposerDraft(draftId)?.codexContextWindowOverride,
        ).toBe(1_000_000);
        // A chat-level percentage travels only with this draft, never as a
        // sticky model option or an inherited account setting.
        useComposerDraftStore
          .getState()
          .setCodexContextPolicy(draftId, { codexPostTurnPercent: 68 });
        useComposerDraftStore.getState().setPrompt(draftId, "First context-bound message");
        await waitForStandaloneComposerText("First context-bound message");
        (await waitForSendButton()).click();
        await vi.waitFor(() =>
          expect(wsRequests.find((body) => body.type === "thread.turn.start")).toMatchObject({
            threadId: draftThreadIdFor(draftId),
            codexContextWindowOverride: 1_000_000,
            codexPostTurnPercent: 68,
            bootstrap: {
              createThread: { codexContextWindowOverride: 1_000_000, codexPostTurnPercent: 68 },
            },
          }),
        );
        const submittedId = draftThreadIdFor(draftId);
        chatViewFixture.fixture.snapshot = addThreadToSnapshot(
          chatViewFixture.fixture.snapshot,
          submittedId,
        );
        chatViewFixture.fixture.snapshot = {
          ...chatViewFixture.fixture.snapshot,
          threads: chatViewFixture.fixture.snapshot.threads.map((thread) =>
            thread.id === submittedId
              ? {
                  ...thread,
                  projectId: null,
                  branch: null,
                  session: null,
                  codexContextWindowOverride: 1_000_000,
                  codexPostTurnPercent: 68,
                }
              : thread,
          ),
        };
        // Match the established draft promotion boundary: received started
        // session evidence, not a bare create shell or elapsed time, owns
        // navigation from the editable draft to its canonical server chat.
        await startPromotedServerThreadViaDomainEvent(submittedId);
        await vi.waitFor(() =>
          expect(mounted.router.state.location.pathname).toBe(serverThreadPath(submittedId)),
        );
        expect(
          selectThreadByRef(useStore.getState(), scopeThreadRef(LOCAL_ENVIRONMENT_ID, submittedId))
            ?.codexContextWindowOverride,
        ).toBe(1_000_000);
        newChatShortcut();
        await vi.waitFor(() =>
          expect(draftIdFromPath(mounted.router.state.location.pathname)).not.toBe(draftId),
        );
        const fresh = draftIdFromPath(mounted.router.state.location.pathname);
        expect(
          useComposerDraftStore.getState().getComposerDraft(fresh)?.codexContextWindowOverride,
        ).toBeUndefined();
        expect(
          useComposerDraftStore.getState().getComposerDraft(fresh)?.codexPostTurnPercent,
        ).toBeUndefined();
        expect(
          JSON.stringify(useComposerDraftStore.getState().stickyModelSelectionByProvider),
        ).not.toContain("codexContextWindowOverride");
      } finally {
        await mounted.cleanup();
      }
    });

    it("preserves latent Codex chat metadata during first claudeAgent bootstrap without a non-Codex turn override", async () => {
      const driver = "claudeAgent";
      const model = "claude-opus-4-8";
      const otherAccount = ProviderInstanceId.make(`context-bootstrap-${driver}`);
      const requested = 1_000_000;
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createProjectlessSnapshot(),
        initialPath: "/",
        configureFixture: (next) => {
          configureContext(next);
          configureStandaloneShortcut(next);
          next.serverConfig = {
            ...next.serverConfig,
            providers: [
              ...next.serverConfig.providers,
              {
                driver: ProviderDriverKind.make(driver),
                instanceId: otherAccount,
                enabled: true,
                installed: true,
                version: "synthetic-context-bootstrap",
                status: "ready",
                auth: { status: "authenticated" },
                checkedAt: NOW_ISO,
                models: [
                  {
                    slug: model,
                    name: `Synthetic ${driver}`,
                    isCustom: false,
                    capabilities: createModelCapabilities({ optionDescriptors: [] }),
                  },
                ],
                slashCommands: [],
                skills: [],
              },
            ],
            settings: {
              ...next.serverConfig.settings,
              providerInstances: {
                ...next.serverConfig.settings.providerInstances,
                [otherAccount]: {
                  driver: ProviderDriverKind.make(driver),
                  defaultModel: model,
                },
              },
            },
          };
        },
        resolveRpc: (body) =>
          body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand ? { sequence: 2 } : undefined,
      });
      try {
        newChatShortcut();
        await vi.waitFor(() =>
          expect(mounted.router.state.location.pathname).toMatch(UUID_ROUTE_RE),
        );
        const draftId = draftIdFromPath(mounted.router.state.location.pathname);
        expect(
          useComposerDraftStore.getState().getComposerDraft(draftId)?.codexContextWindowOverride,
        ).toBeUndefined();
        await openContextEditor();
        await expect.element(contextInput()).toHaveValue(null);
        await contextInput().fill("1000000");
        await page.getByRole("button", { name: "Save", exact: true }).click();
        expect(
          useComposerDraftStore.getState().getComposerDraft(draftId)?.codexContextWindowOverride,
        ).toBe(requested);
        useComposerDraftStore
          .getState()
          .setModelSelection(draftId, createModelSelection(otherAccount, model));
        await vi.waitFor(() =>
          expect(findComposerProviderModelPicker()?.textContent).toContain(`Synthetic ${driver}`),
        );
        const controls = document.querySelector('button[aria-label="More composer controls"]');
        if (controls !== null) {
          await page.elementLocator(controls).click();
          const menu = page.getByRole("menu");
          await expect.element(menu).toBeVisible();
          await expect
            .element(menu.getByRole("menuitem", { name: "Context window…", exact: true }))
            .not.toBeInTheDocument();
          await userEvent.keyboard("{Escape}");
        }
        expect(
          useComposerDraftStore.getState().getComposerDraft(draftId)?.codexContextWindowOverride,
        ).toBe(requested);
        useComposerDraftStore
          .getState()
          .setPrompt(draftId, "First message after changing the draft provider");
        await waitForStandaloneComposerText("First message after changing the draft provider");
        (await waitForSendButton()).click();
        await vi.waitFor(() =>
          expect(wsRequests.find((body) => body.type === "thread.turn.start")).toMatchObject({
            threadId: draftThreadIdFor(draftId),
            modelSelection: { instanceId: otherAccount, model },
            bootstrap: {
              createThread: {
                modelSelection: { instanceId: otherAccount, model },
                codexContextWindowOverride: requested,
              },
            },
          }),
        );
        const sent = wsRequests.find((body) => body.type === "thread.turn.start")!;
        expect(sent).not.toHaveProperty("codexContextWindowOverride");
        expect(sent.modelSelection).not.toHaveProperty("options.codexContextWindowOverride");
        expect(
          JSON.stringify(useComposerDraftStore.getState().stickyModelSelectionByProvider),
        ).not.toContain("codexContextWindowOverride");
        expect(
          wsRequests.some(
            (body) => body.type === "thread.meta.update" || body.type === "thread.session.stop",
          ),
        ).toBe(false);
      } finally {
        await mounted.cleanup();
      }
    });
  });

  it("edits the exact standalone chat policy, preserves the other driver and sends its captured override", async () => {
    const base = createSnapshotForTargetUser({
      targetMessageId: MessageId.make("limit-integration"),
      targetText: "History",
      history: "essential",
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...base,
        projects: [],
        threads: base.threads.map((thread) => ({
          ...thread,
          projectId: null,
          branch: null,
          worktreePath: null,
          subagentLimits: { codex: 3, claude: 8 },
          session: thread.session ? { ...thread.session, maxConcurrentSubagents: 3 } : null,
        })),
      },
      configureFixture: (next) => {
        next.serverConfig = {
          ...next.serverConfig,
          providers: next.serverConfig.providers.map((provider) => ({
            ...provider,
            runtimeCapabilities: {
              liveSteer: "unsupported",
              threadGoals: "unsupported",
              ...provider.runtimeCapabilities,
              subagentConcurrency: true,
            },
          })),
        };
      },
      resolveRpc: (body) =>
        body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand ? { sequence: 2 } : undefined,
    });
    try {
      await waitForServerConfigToApply();
      await page.getByRole("button", { name: "More composer controls", exact: true }).click();
      await page.getByRole("menuitem", { name: "Subagent limit…", exact: true }).click();
      await page
        .getByRole("spinbutton", { name: "Maximum concurrent subagents", exact: true })
        .fill("4");
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await vi.waitFor(() =>
        expect(
          wsRequests.find(
            (body) =>
              body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              body.type === "thread.meta.update",
          ),
        ).toMatchObject({ threadId: THREAD_ID, subagentLimits: { codex: 4, claude: 8 } }),
      );
      expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.subagentLimits).toEqual(
        { codex: 4, claude: 8 },
      );
      useComposerDraftStore.getState().setPrompt(THREAD_REF, "Use this saved policy");
      await vi.waitFor(() =>
        expect(document.querySelector('[contenteditable="true"]')?.textContent).toContain(
          "Use this saved policy",
        ),
      );
      (await waitForSendButton()).click();
      await vi.waitFor(() =>
        expect(
          wsRequests.find(
            (body) =>
              body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              body.type === "thread.turn.start",
          ),
        ).toMatchObject({ threadId: THREAD_ID, subagentLimits: { codex: 4, claude: 8 } }),
      );
    } finally {
      await mounted.cleanup();
    }
  });

  describe("acknowledged subagent-policy ownership", () => {
    const alternateAccount = ProviderInstanceId.make("codex_limit_alternate");
    function policySnapshot() {
      const base = createSnapshotForTargetUser({
        targetMessageId: MessageId.make("limit-ownership"),
        targetText: "Synthetic policy history",
        history: "essential",
      });
      return {
        ...base,
        threads: base.threads.map((thread) => ({
          ...thread,
          subagentLimits: { codex: 3, claude: 8 },
          session: thread.session ? { ...thread.session, maxConcurrentSubagents: 3 } : null,
        })),
      };
    }
    function configureLimitFixture(next: TestFixture) {
      const baseProvider = next.serverConfig.providers[0]!;
      next.serverConfig = {
        ...next.serverConfig,
        providers: [
          ...next.serverConfig.providers,
          {
            ...baseProvider,
            instanceId: alternateAccount,
            displayName: "Alternate policy account",
          },
        ].map((provider) => ({
          ...provider,
          runtimeCapabilities: {
            liveSteer: "unsupported",
            threadGoals: "unsupported",
            ...provider.runtimeCapabilities,
            subagentConcurrency: true,
          },
        })),
        settings: {
          ...next.serverConfig.settings,
          providerInstances: {
            ...next.serverConfig.settings.providerInstances,
            [alternateAccount]: { driver: ProviderDriverKind.make("codex"), enabled: true },
          },
        },
      };
    }
    function publishPolicy(limits: { codex?: number; claude?: number }) {
      const snapshotSequence = chatViewFixture.fixture.snapshot.snapshotSequence + 1;
      const thread = { ...chatViewFixture.fixture.snapshot.threads[0]!, subagentLimits: limits };
      chatViewFixture.fixture.snapshot = {
        ...chatViewFixture.fixture.snapshot,
        snapshotSequence,
        threads: [thread],
      };
      rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
        kind: "snapshot",
        snapshot: { snapshotSequence, thread },
      });
    }
    async function openPolicyEditor() {
      await page.getByRole("button", { name: "More composer controls", exact: true }).click();
      await page.getByRole("menuitem", { name: /^Subagent limit…/ }).click();
      await expect.element(page.getByRole("dialog", { name: "Subagent limit" })).toBeVisible();
    }
    async function waitForPolicy(limits: { codex?: number; claude?: number }) {
      await vi.waitFor(() =>
        expect(selectThreadByRef(useStore.getState(), THREAD_REF)?.subagentLimits).toEqual(limits),
      );
    }
    async function revokeRuntimeCapability() {
      chatViewFixture.fixture.serverConfig = {
        ...chatViewFixture.fixture.serverConfig,
        providers: chatViewFixture.fixture.serverConfig.providers.map((provider) => ({
          ...provider,
          runtimeCapabilities: { liveSteer: "unsupported", threadGoals: "unsupported" },
        })),
      };
      rpcHarness.emitStreamValue(WS_METHODS.subscribeServerConfig, {
        version: 1,
        type: "snapshot",
        config: encodeServerConfig(chatViewFixture.fixture.serverConfig),
      });
      await vi.waitFor(() =>
        expect(getServerConfig()?.providers[0]?.runtimeCapabilities?.subagentConcurrency).toBe(
          undefined,
        ),
      );
    }
    it("preserves our newer ACK over earlier external projection until exact policy catches up", async (context) => {
      let resolveAck!: (result: { sequence: number }) => void;
      const acknowledgement = new Promise<{ sequence: number }>((resolve) => {
        resolveAck = resolve;
      });
      let ackReleased = false;
      const releaseAck = () => {
        if (ackReleased) return;
        ackReleased = true;
        resolveAck({ sequence: 3 });
      };
      const owner = createChatViewCallerOwner(context, mountChatView, {
        label: "subagent-newer-ack",
        beforeDrain: releaseAck,
      });
      const requested = { codex: 6, claude: 8 };
      await owner.run(async () => {
        await owner.mount({
          viewport: DEFAULT_VIEWPORT,
          snapshot: policySnapshot(),
          configureFixture: configureLimitFixture,
          resolveRpc: (body) =>
            body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand
              ? body.type === "thread.meta.update"
                ? acknowledgement
                : { sequence: 4 }
              : undefined,
        });
        await owner.own("controls", () =>
          page.getByRole("button", { name: "More composer controls", exact: true }).click(),
        );
        await owner.own("editor", () =>
          page.getByRole("menuitem", { name: /^Subagent limit…/ }).click(),
        );
        await owner.own("editor", () =>
          expect.element(page.getByRole("dialog", { name: "Subagent limit" })).toBeVisible(),
        );
        await owner.own("input", () =>
          page.getByRole("spinbutton", { name: "Maximum concurrent subagents" }).fill("6"),
        );
        await owner.own("save", () =>
          page.getByRole("button", { name: "Save", exact: true }).click(),
        );
        await owner.own("request", () =>
          vi.waitFor(() =>
            expect(wsRequests.some((body) => body.type === "thread.meta.update")).toBe(true),
          ),
        );
        owner.assertActive();
        publishPolicy({ codex: 9, claude: 8 }); // External commit at sequence2.
        await owner.own("canonical", () => waitForPolicy({ codex: 9, claude: 8 }));
        releaseAck(); // Our save committed after that external update.
        owner.mark("ack");
        await owner.own("overlay", () =>
          vi.waitFor(() =>
            expect(
              useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.subagentLimits,
            ).toEqual(requested),
          ),
        );
        owner.assertActive();
        useComposerDraftStore.getState().setPrompt(THREAD_REF, "Use the acknowledged newer policy");
        const sendButton = await owner.own("send-target", () => waitForSendButton());
        owner.assertActive();
        sendButton.click();
        owner.mark("send");
        await owner.own("receipt", () =>
          vi.waitFor(() =>
            expect(wsRequests.find((body) => body.type === "thread.turn.start")).toMatchObject({
              subagentLimits: requested,
            }),
          ),
        );
        owner.assertActive();
        publishPolicy(requested); // Exact thread snapshot reaches ACK sequence3.
        await owner.own("canonical", () => waitForPolicy(requested));
        await owner.own("overlay", () =>
          vi.waitFor(() =>
            expect(
              useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.subagentLimits,
            ).toBeUndefined(),
          ),
        );
        // The other channel may still deliver its older policy. It must
        // not replace either the canonical value or its exact authority.
        owner.assertActive();
        rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeShell, {
          kind: "thread-upserted",
          sequence: 2,
          thread: {
            ...toShellThread(chatViewFixture.fixture.snapshot.threads[0]!),
            subagentLimits: { codex: 9, claude: 8 },
          },
        });
        await owner.own("layout", () => waitForLayout());
        expect(selectThreadByRef(useStore.getState(), THREAD_REF)?.subagentLimits).toEqual(
          requested,
        );
        expect(
          useStore.getState().environmentStateById[LOCAL_ENVIRONMENT_ID]
            ?.subagentPolicySequenceByThreadId?.[THREAD_ID],
        ).toBe(3);
      });
    });
    it("keeps control-only compaction available with an unsupported remembered numeric policy", async () => {
      const base = policySnapshot();
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: {
          ...base,
          threads: base.threads.map((thread) => ({
            ...thread,
            subagentLimits: { codex: 6 },
            session: thread.session
              ? { ...thread.session, providerInstanceId: ProviderInstanceId.make("codex") }
              : null,
          })),
        },
        resolveRpc: (body) =>
          body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand ? { sequence: 2 } : undefined,
      });
      try {
        useComposerDraftStore.getState().setPrompt(THREAD_REF, "/compact");
        (await waitForSendButton()).click();
        await vi.waitFor(() =>
          expect(wsRequests.find((body) => body.type === "thread.compact")).toMatchObject({
            threadId: THREAD_ID,
            providerInstanceId: "codex",
          }),
        );
        expect(
          wsRequests.some(
            (body) => body.type === "thread.turn.start" || body.type === "thread.create",
          ),
        ).toBe(false);
        expect(selectThreadByRef(useStore.getState(), THREAD_REF)?.subagentLimits).toEqual({
          codex: 6,
        });
        expect(document.body.textContent).not.toContain(
          "does not support the saved subagent limit",
        );
      } finally {
        await mounted.cleanup();
      }
    });
    it("discards a restored orphan server overlay without losing unsent content", async () => {
      const base = policySnapshot();
      const canonical = { codex: 9, claude: 8 };
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: {
          ...base,
          threads: base.threads.map((thread) => ({ ...thread, subagentLimits: canonical })),
        },
        configureFixture: (next) => {
          configureLimitFixture(next);
          // A browser reload can restore persistent storage without running
          // the old pane's cleanup. No ACK scope survives to own this value.
          useComposerDraftStore.getState().setSubagentLimits(THREAD_REF, { codex: 6, claude: 8 });
          useComposerDraftStore.getState().setPrompt(THREAD_REF, "Unsent content survives reload");
        },
        resolveRpc: (body) =>
          body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand ? { sequence: 20 } : undefined,
      });
      try {
        await vi.waitFor(() => {
          const draft = useComposerDraftStore.getState().getComposerDraft(THREAD_REF);
          expect(draft?.subagentLimits).toBeUndefined();
          expect(draft?.prompt).toBe("Unsent content survives reload");
        });
        await openPolicyEditor();
        await expect
          .element(page.getByRole("spinbutton", { name: "Maximum concurrent subagents" }))
          .toHaveValue(9);
        await page.getByRole("dialog").getByRole("button", { name: "Close", exact: true }).click();
        (await waitForSendButton()).click();
        await vi.waitFor(() =>
          expect(wsRequests.find((body) => body.type === "thread.turn.start")).toMatchObject({
            threadId: THREAD_ID,
            subagentLimits: canonical,
          }),
        );
      } finally {
        await mounted.cleanup();
      }
    });
    it("bootstraps an inherited numeric draft without clearing the saved account preference", async () => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createProjectlessSnapshot(),
        initialPath: "/",
        configureFixture: (next) => {
          configureStandaloneShortcut(next);
          next.serverConfig = {
            ...next.serverConfig,
            settings: {
              ...next.serverConfig.settings,
              defaultProviderInstanceId: ProviderInstanceId.make("codex"),
              providerInstances: {
                ...next.serverConfig.settings.providerInstances,
                [ProviderInstanceId.make("codex")]: {
                  driver: ProviderDriverKind.make("codex"),
                  defaultModel: "gpt-5",
                  defaultMaxConcurrentSubagents: 6,
                },
              },
            },
          };
        },
        resolveRpc: (body) =>
          body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand ? { sequence: 2 } : undefined,
      });
      try {
        newChatShortcut();
        await vi.waitFor(() =>
          expect(mounted.router.state.location.pathname).toMatch(UUID_ROUTE_RE),
        );
        const draftId = draftIdFromPath(mounted.router.state.location.pathname);
        const submittedId = draftThreadIdFor(draftId);
        const prompt = "Use the current policy without clearing my saved preference";
        expect(
          useComposerDraftStore.getState().getComposerDraft(draftId)?.subagentLimits,
        ).toBeUndefined();
        useComposerDraftStore.getState().setPrompt(draftId, prompt);
        await waitForStandaloneComposerText(prompt);
        (await waitForSendButton()).click();
        await vi.waitFor(() =>
          expect(wsRequests.filter((body) => body.type === "thread.turn.start")).toHaveLength(1),
        );
        const submitted = wsRequests.find((body) => body.type === "thread.turn.start")!;
        expect(submitted).toMatchObject({
          threadId: submittedId,
          message: { text: prompt, attachments: [] },
          bootstrap: { createThread: { projectId: null } },
        });
        expect(submitted).not.toHaveProperty("subagentLimits");
        expect(
          getServerConfig()?.settings.providerInstances[ProviderInstanceId.make("codex")]
            ?.defaultMaxConcurrentSubagents,
        ).toBe(6);
        expect(wsRequests.some((body) => body.type === "thread.meta.update")).toBe(false);
      } finally {
        await mounted.cleanup();
      }
    });
    it("uses current durable policy for a parked queue, including runtime downgrade=true", async () => {
      const base = policySnapshot();
      const thread = base.threads[0]!;
      const running = {
        ...base,
        threads: [
          {
            ...thread,
            session: thread.session ? { ...thread.session, status: "running" as const } : null,
          },
        ],
      };
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: running,
        configureFixture: configureLimitFixture,
        resolveRpc: (body) =>
          body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand ? { sequence: 2 } : undefined,
      });
      try {
        await openPolicyEditor();
        await page.getByRole("spinbutton", { name: "Maximum concurrent subagents" }).fill("6");
        await page.getByRole("button", { name: "Save", exact: true }).click();
        await vi.waitFor(() =>
          expect(
            useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.subagentLimits,
          ).toEqual({ codex: 6, claude: 8 }),
        );
        useComposerDraftStore
          .getState()
          .setPrompt(THREAD_REF, "Queue before the other client changes policy");
        await page.getByRole("button", { name: "Queue message", exact: true }).click();
        await vi.waitFor(() =>
          expect(
            document.querySelector('[data-cafe-followup-queue="true"]')?.textContent,
          ).toContain("Queue before the other client changes policy"),
        );
        publishPolicy({ codex: 9, claude: 8 });
        await waitForPolicy({ codex: 9, claude: 8 });
        await revokeRuntimeCapability();
        const current = chatViewFixture.fixture.snapshot.threads[0]!;
        const snapshotSequence = chatViewFixture.fixture.snapshot.snapshotSequence + 1;
        const idle = {
          ...current,
          session: current.session ? { ...current.session, status: "ready" as const } : null,
        };
        chatViewFixture.fixture.snapshot = {
          ...chatViewFixture.fixture.snapshot,
          snapshotSequence,
          threads: [idle],
        };
        rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
          kind: "snapshot",
          snapshot: { snapshotSequence, thread: idle },
        });
        rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeShell, {
          kind: "thread-upserted",
          sequence: snapshotSequence,
          thread: { ...toShellThread(idle), subagentLimits: idle.subagentLimits },
        });
        await vi.waitFor(() => {
          const queued = wsRequests.find(
            (body) =>
              body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              body.type === "thread.turn.start",
          );
          expect(wsRequests.filter((body) => body.type === "thread.turn.start")).toHaveLength(1);
          expect(queued).toMatchObject({
            threadId: THREAD_ID,
            message: { text: "Queue before the other client changes policy", attachments: [] },
          });
          expect(queued).not.toHaveProperty("subagentLimits");
          expect(selectThreadByRef(useStore.getState(), THREAD_REF)?.subagentLimits).toEqual({
            codex: 9,
            claude: 8,
          });
        });
      } finally {
        await mounted.cleanup();
      }
    });
    it("releases exact-owner ACK authority after thread changes before ACK", async (context) => {
      let resolveAck!: (result: { sequence: number }) => void;
      const acknowledgement = new Promise<{ sequence: number }>((resolve) => {
        resolveAck = resolve;
      });
      let ackReleased = false;
      const releaseAck = () => {
        if (ackReleased) return;
        ackReleased = true;
        resolveAck({ sequence: 3 });
      };
      const caller = createChatViewCallerOwner(context, mountChatView, {
        label: "subagent-owner-release",
        beforeDrain: releaseAck,
      });
      const openOwnedPolicyEditor = async () => {
        await caller.own("controls", () =>
          page.getByRole("button", { name: "More composer controls", exact: true }).click(),
        );
        await caller.own("editor", () =>
          page.getByRole("menuitem", { name: /^Subagent limit…/ }).click(),
        );
        await caller.own("editor", () =>
          expect.element(page.getByRole("dialog", { name: "Subagent limit" })).toBeVisible(),
        );
      };
      const base = policySnapshot();
      const secondId = "limit-other-thread" as ThreadId;
      const mounted = await caller.mount({
        viewport: DEFAULT_VIEWPORT,
        snapshot: addThreadToSnapshot(base, secondId),
        configureFixture: configureLimitFixture,
        resolveRpc: (body) =>
          body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand ? acknowledgement : undefined,
      });
      try {
        await openOwnedPolicyEditor();
        await caller.own("input", () =>
          page.getByRole("spinbutton", { name: "Maximum concurrent subagents" }).fill("6"),
        );
        await caller.own("save", () =>
          page.getByRole("button", { name: "Save", exact: true }).click(),
        );
        await caller.own("request", () =>
          vi.waitFor(() =>
            expect(wsRequests.some((body) => body.type === "thread.meta.update")).toBe(true),
          ),
        );
        await caller.own("route", () =>
          mounted.router.navigate({
            to: "/$environmentId/$threadId",
            params: { environmentId: LOCAL_ENVIRONMENT_ID, threadId: secondId },
          }),
        );
        await caller.own("closed", () =>
          vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull()),
        );
        releaseAck();
        caller.mark("ack");
        await caller.own("layout", () => waitForLayout());
        await caller.own("overlay", () =>
          vi.waitFor(() => {
            expect(
              useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.subagentLimits,
            ).toBeUndefined();
            expect(
              useComposerDraftStore.getState().getComposerDraft(threadRefFor(secondId))
                ?.subagentLimits,
            ).toBeUndefined();
          }),
        );
      } finally {
        await caller.cleanup();
      }
    });
  });

  it("uses global account and model defaults while an unrelated project is active", async () => {
    const account = ProviderInstanceId.make("codex_standalone_default");
    const base = createSnapshotForTargetUser({
      targetMessageId: MessageId.make("standalone-defaults"),
      targetText: "Unrelated project",
      history: "essential",
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...base,
        projects: base.projects.map((project) => ({
          ...project,
          defaultModelSelection: createModelSelection(
            ProviderInstanceId.make("codex"),
            "gpt-project-specific",
          ),
        })),
      },
      configureFixture: (next) => {
        configureStandaloneShortcut(next);
        next.serverConfig = {
          ...next.serverConfig,
          providers: [
            ...next.serverConfig.providers,
            {
              ...next.serverConfig.providers[0]!,
              instanceId: account,
              displayName: "Global chat account",
            },
          ],
          settings: {
            ...next.serverConfig.settings,
            defaultProviderInstanceId: account,
            providerInstances: {
              ...next.serverConfig.settings.providerInstances,
              [account]: {
                driver: ProviderDriverKind.make("codex"),
                displayName: "Global chat account",
                defaultModel: "gpt-5",
                defaultMaxConcurrentSubagents: 6,
              },
            },
          },
        };
      },
    });
    try {
      newChatShortcut();
      await vi.waitFor(() => expect(mounted.router.state.location.pathname).toMatch(UUID_ROUTE_RE));
      const draftId = draftIdFromPath(mounted.router.state.location.pathname);
      expect(useComposerDraftStore.getState().getDraftSession(draftId)?.projectId).toBeNull();
      expect(useComposerDraftStore.getState().getComposerDraft(draftId)).toMatchObject({
        activeProvider: account,
        modelSelectionByProvider: { [account]: { instanceId: account, model: "gpt-5" } },
      });
      expect(
        useComposerDraftStore.getState().getComposerDraft(draftId)?.subagentLimits,
      ).toBeUndefined();
      expect(
        useComposerDraftStore.getState().logicalProjectDraftThreadKeyByLogicalProjectKey,
      ).toEqual({});
    } finally {
      await mounted.cleanup();
    }
  });

  it("reuses the standalone editor, preserves sidebar mode, and adds a chat only on first send", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createProjectlessSnapshot(),
      initialPath: "/",
      configureFixture: (next) => {
        configureStandaloneShortcut(next);
        next.serverConfig = {
          ...next.serverConfig,
          providers: next.serverConfig.providers.map((provider) => ({
            ...provider,
            runtimeCapabilities: {
              liveSteer: "unsupported",
              threadGoals: "unsupported",
              subagentConcurrency: true,
            },
          })),
        };
      },
      resolveRpc: (body) =>
        body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand ? { sequence: 2 } : undefined,
    });
    try {
      // With no saved project or chat the dashboard must still be at the
      // empty route before the first user action creates a local draft.
      expect(mounted.router.state.location.pathname).toBe("/");
      // Exercise the Projects Chats heading action before the global shortcut.
      const newChat = page
        .getByLabelText("Standalone chats", { exact: true })
        .getByRole("button", { name: "New chat", exact: true });
      await newChat.click();
      await vi.waitFor(() => expect(mounted.router.state.location.pathname).toMatch(UUID_ROUTE_RE));
      const draftId = draftIdFromPath(mounted.router.state.location.pathname);
      const threadId = draftThreadIdFor(draftId);
      expect(useDeskStore.getState().desk.sidebarMode).toBe("projects");
      expect(useDeskStore.getState().desk.groups.g1?.tabs).toEqual([]);
      expect(useDeskStore.getState().activeDraftId).toBe(draftId);
      expect(document.querySelector("[data-desk-tab-key]")).toBeNull();
      expect(document.body.textContent).toContain("No chats yet");
      useComposerDraftStore.getState().setSubagentLimits(draftId, { codex: 5 });
      useComposerDraftStore.getState().setPrompt(draftId, "First standalone conversation");
      await waitForStandaloneComposerText("First standalone conversation");
      await newChat.click();
      await waitForLayout();
      expect(mounted.router.state.location.pathname).toBe(`/draft/${draftId}`);
      expect(Object.keys(useComposerDraftStore.getState().draftThreadsByThreadKey)).toEqual([
        draftId,
      ]);
      await waitForStandaloneComposerText("First standalone conversation");
      await page.getByRole("button", { name: "Desk", exact: true }).click();
      const deskNewChat = page.getByRole("button", {
        name: "New chat in active tab group",
        exact: true,
      });
      await expect.element(deskNewChat).toBeVisible();
      await deskNewChat.click();
      await waitForLayout();
      expect(mounted.router.state.location.pathname).toBe(`/draft/${draftId}`);
      expect(Object.keys(useComposerDraftStore.getState().draftThreadsByThreadKey)).toEqual([
        draftId,
      ]);
      await waitForStandaloneComposerText("First standalone conversation");
      expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.subagentLimits).toEqual({
        codex: 5,
      });
      newChatShortcut();
      await waitForLayout();
      expect(mounted.router.state.location.pathname).toBe(`/draft/${draftId}`);
      expect(useDeskStore.getState().desk.sidebarMode).toBe("desk");
      expect(document.querySelector("[data-desk-chat-row]")).toBeNull();
      expect(useDeskStore.getState().desk.groups.g1?.tabs).toEqual([]);
      // The collapsed header is another entrypoint to the exact same draft,
      // not a project-derived creation path or an implicit first submission.
      const closeSidebar = document.querySelector<HTMLButtonElement>(
        '[data-slot="sidebar-header"] [data-sidebar="trigger"]',
      )!;
      await page.elementLocator(closeSidebar).click();
      const headerNewChat = await waitForElement(
        () =>
          document.querySelector<HTMLButtonElement>(
            '[data-sidebar="content-controls"]:not([hidden]) button[aria-label="New chat"]',
          ),
        "Collapsed-header New chat action missing",
      );
      await expect.element(headerNewChat).toBeEnabled();
      await page.elementLocator(headerNewChat).click();
      await waitForStandaloneComposerText("First standalone conversation");
      expect(mounted.router.state.location.pathname).toBe(`/draft/${draftId}`);
      expect(Object.keys(useComposerDraftStore.getState().draftThreadsByThreadKey)).toEqual([
        draftId,
      ]);
      expect(useComposerDraftStore.getState().getDraftSession(draftId)?.environmentId).toBe(
        LOCAL_ENVIRONMENT_ID,
      );
      expect(useDeskStore.getState().draftEditors[draftId]?.groupId).toBe("g1");
      expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.subagentLimits).toEqual({
        codex: 5,
      });
      expect(useDeskStore.getState().desk.sidebarMode).toBe("desk");
      expect(useDeskStore.getState().desk.groups.g1?.tabs).toEqual([]);
      expect(
        wsRequests.some((body) => body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand),
      ).toBe(false);
      expect(document.querySelector('[aria-label="Open in"]')).toBeNull();
      expect(document.body.textContent).not.toContain("Current checkout");
      (await waitForSendButton()).click();
      await vi.waitFor(() => {
        const request = wsRequests.find(
          (body) =>
            body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
            body.type === "thread.turn.start",
        );
        expect(request).toMatchObject({
          threadId,
          runtimeMode: "full-access",
          subagentLimits: { codex: 5 },
          bootstrap: {
            createThread: {
              projectId: null,
              branch: null,
              worktreePath: null,
              subagentLimits: { codex: 5 },
            },
          },
        });
      });
      chatViewFixture.fixture.snapshot = addThreadToSnapshot(
        chatViewFixture.fixture.snapshot,
        threadId,
      );
      chatViewFixture.fixture.snapshot = {
        ...chatViewFixture.fixture.snapshot,
        threads: chatViewFixture.fixture.snapshot.threads.map((thread) =>
          thread.id === threadId
            ? { ...thread, projectId: null, branch: null, worktreePath: null }
            : thread,
        ),
      };
      await startPromotedServerThreadViaDomainEvent(threadId);
      await vi.waitFor(() => {
        expect(useDeskStore.getState().desk.groups.g1?.tabs).toEqual([
          deskTabKey({ kind: "server", threadRef: threadRefFor(threadId) }),
        ]);
        expect(document.querySelectorAll("[data-desk-chat-row]")).toHaveLength(1);
        expect(useDeskStore.getState().activeDraftId).toBeNull();
        expect(mounted.router.state.location.pathname).toBe(serverThreadPath(threadId));
      });
      expect(useDeskStore.getState().desk.sidebarMode).toBe("desk");
      const reopenSidebar = document.querySelector<HTMLButtonElement>(
        '[data-sidebar="content-controls"]:not([hidden]) [data-sidebar="trigger"]',
      )!;
      await page.elementLocator(reopenSidebar).click();
      await page.getByRole("button", { name: "Projects", exact: true }).click();
      await expect.element(page.getByTestId(`thread-row-${threadId}`)).toBeVisible();
      expect(document.querySelectorAll('[data-testid^="thread-row-"]')).toHaveLength(1);
      expect(
        useComposerDraftStore.getState().logicalProjectDraftThreadKeyByLogicalProjectKey,
      ).toEqual({});
    } finally {
      await mounted.cleanup();
    }
  });

  it("captures the editor's group and promotes its first send without stealing a newer editor", async (context) => {
    let release!: (value: { sequence: number }) => void;
    const pending = new Promise<{ sequence: number }>((resolve) => {
      release = resolve;
    });
    let startReleased = false;
    const releaseStart = () => {
      if (startReleased) return;
      startReleased = true;
      release({ sequence: 2 });
    };
    const owner = createChatViewCallerOwner(context, mountChatView, {
      label: "editor-promotion",
      beforeDrain: releaseStart,
    });
    const firstSavedId = ThreadId.make("standalone-saved-one");
    const secondSavedId = ThreadId.make("standalone-saved-two");
    const withSaved = addThreadToSnapshot(
      addThreadToSnapshot(createProjectlessSnapshot(), firstSavedId),
      secondSavedId,
    );
    await owner.run(async () => {
      const mounted = await owner.mount({
        viewport: { ...DEFAULT_VIEWPORT, width: 1800, height: 1000 },
        snapshot: {
          ...withSaved,
          threads: withSaved.threads.map((thread) => ({
            ...thread,
            projectId: null,
            branch: null,
            worktreePath: null,
          })),
        },
        initialPath: "/",
        configureFixture: configureStandaloneShortcut,
        resolveRpc: (body) =>
          body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
          body.type === "thread.turn.start"
            ? pending
            : undefined,
      });
      owner.assertActive();
      const desk = useDeskStore.getState();
      desk.dispatch({
        type: "open",
        target: { kind: "server", threadRef: threadRefFor(firstSavedId) },
      });
      desk.dispatch({
        type: "open",
        target: { kind: "server", threadRef: threadRefFor(secondSavedId) },
      });
      const secondKey = deskTabKey({ kind: "server", threadRef: threadRefFor(secondSavedId) });
      desk.dispatch({ type: "split", tabKey: secondKey, targetGroupId: "g1", edge: "right" });
      desk.dispatch({ type: "sidebarMode", mode: "desk" });
      const capturedGroup = useDeskStore.getState().desk.activeGroupId;
      await owner.own("layout", () => waitForLayout());
      // The Desk heading uses the same pending-editor flow and captures the
      // exact active group, not the saved chat visible in another pane.
      const deskNewChat = page.getByRole("button", {
        name: "New chat in active tab group",
        exact: true,
      });
      await owner.own("editor", () => expect.element(deskNewChat).toBeVisible());
      await owner.own("editor", () => deskNewChat.click());
      await owner.own("route", () =>
        vi.waitFor(() => expect(mounted.router.state.location.pathname).toMatch(UUID_ROUTE_RE)),
      );
      const first = draftIdFromPath(mounted.router.state.location.pathname);
      const firstThreadId = draftThreadIdFor(first);
      expect(useDeskStore.getState().draftEditors[first]?.groupId).toBe(capturedGroup);
      expect(useDeskStore.getState().desk.groups[capturedGroup]?.tabs).toEqual([secondKey]);
      expect(
        wsRequests.some((body) => body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand),
      ).toBe(false);
      owner.assertActive();
      useComposerDraftStore.getState().setPrompt(first, "Send the first chat");
      await owner.own("prompt", () => waitForStandaloneComposerText("Send the first chat"));
      const firstPane = await owner.own("send-target", () =>
        waitForElement(
          () => document.querySelector<HTMLElement>('.desk-pane[data-active="true"]'),
          "First Desk pane missing",
        ),
      );
      owner.assertActive();
      firstPane.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')!.click();
      owner.mark("send");
      await owner.own("request", () =>
        vi.waitFor(() =>
          expect(
            wsRequests.some(
              (body) =>
                body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                body.type === "thread.turn.start",
            ),
          ).toBe(true),
        ),
      );
      const originalKey = deskTabKey({ kind: "server", threadRef: threadRefFor(firstSavedId) });
      const originalTab = await owner.own("tab", () =>
        waitForElement(
          () =>
            Array.from(document.querySelectorAll<HTMLButtonElement>("[data-desk-tab-key]")).find(
              (tab) => tab.dataset.deskTabKey === originalKey,
            ) ?? null,
          "Saved standalone tab missing",
        ),
      );
      await owner.own("tab", () => userEvent.click(originalTab));
      await owner.own("route", () =>
        vi.waitFor(() =>
          expect(mounted.router.state.location.pathname).toBe(serverThreadPath(firstSavedId)),
        ),
      );
      // The global shortcut observes the same exact first-send gate.
      owner.assertActive();
      newChatShortcut();
      owner.mark("draft");
      await owner.own("route", () =>
        vi.waitFor(() => expect(mounted.router.state.location.pathname).toMatch(UUID_ROUTE_RE)),
      );
      const newer = draftIdFromPath(mounted.router.state.location.pathname);
      expect(newer).not.toBe(first);
      expect(useDeskStore.getState().draftEditors[newer]?.groupId).toBe("g1");
      owner.assertActive();
      useComposerDraftStore.getState().setPrompt(newer, "Newer composer survives");
      await owner.own("prompt", () => waitForStandaloneComposerText("Newer composer survives"));
      releaseStart();
      owner.mark("ack");
      owner.assertActive();
      chatViewFixture.fixture.snapshot = addThreadToSnapshot(
        chatViewFixture.fixture.snapshot,
        firstThreadId,
      );
      chatViewFixture.fixture.snapshot = {
        ...chatViewFixture.fixture.snapshot,
        threads: chatViewFixture.fixture.snapshot.threads.map((thread) =>
          thread.id === firstThreadId
            ? { ...thread, projectId: null, branch: null, worktreePath: null }
            : thread,
        ),
      };
      await owner.own("snapshot", () => startPromotedServerThreadViaDomainEvent(firstThreadId));
      await owner.own("receipt", () =>
        vi.waitFor(() => {
          expect(useDeskStore.getState().desk.groups[capturedGroup]?.tabs).toContain(
            deskTabKey({ kind: "server", threadRef: threadRefFor(firstThreadId) }),
          );
          expect(useDeskStore.getState().desk.groups[capturedGroup]?.activeTabKey).toBe(secondKey);
          expect(useDeskStore.getState().desk.activeGroupId).toBe("g1");
          expect(useDeskStore.getState().activeDraftId).toBe(newer);
          expect(mounted.router.state.location.pathname).toBe(`/draft/${newer}`);
        }),
      );
      await owner.own("prompt", () => waitForStandaloneComposerText("Newer composer survives"));
      expect(useDeskStore.getState().desk.sidebarMode).toBe("desk");
      expect(
        wsRequests.filter(
          (body) =>
            body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
            body.type === "thread.turn.start",
        ),
      ).toHaveLength(1);
    });
  });

  it("dispatches a persisted standalone follow-up with no project metadata", async () => {
    const base = createSnapshotForTargetUser({
      targetMessageId: MessageId.make("standalone-queue"),
      targetText: "Standalone history",
      history: "essential",
    });
    const snapshot = {
      ...base,
      projects: [],
      threads: base.threads.map((thread) => ({
        ...thread,
        projectId: null,
        runtimeMode: "approval-required" as const,
        branch: null,
        worktreePath: null,
      })),
    };
    const persistence = createFollowUpQueuePersistence();
    expect(
      (
        await persistence.save(LOCAL_ENVIRONMENT_ID, [
          {
            id: "standalone-persisted-followup",
            environmentId: LOCAL_ENVIRONMENT_ID,
            threadId: THREAD_ID,
            promptText: "Continue standalone history",
            images: [],
            files: [],
            provider: ProviderDriverKind.make("codex"),
            model: "gpt-5",
            promptEffort: null,
            modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5"),
            runtimeMode: "approval-required",
            interactionMode: "default",
            queuedAt: isoAt(1000),
            blockedReason: null,
          },
        ])
      ).ok,
    ).toBe(true);
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot,
      resolveRpc: (body) =>
        body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand ? { sequence: 2 } : undefined,
    });
    try {
      await vi.waitFor(
        () =>
          expect(
            wsRequests.find(
              (body) =>
                body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                body.type === "thread.turn.start",
            ),
          ).toMatchObject({
            threadId: THREAD_ID,
            message: { text: "Continue standalone history" },
            runtimeMode: "full-access",
          }),
        { timeout: 8_000, interval: 16 },
      );
      expect(document.body.textContent).not.toContain("Project metadata is not loaded yet");
    } finally {
      await mounted.cleanup();
    }
  });

  it("retains standalone content when an older owner server omits the capability", async () => {
    const draftId = DraftId.make("unsupported-server-draft");
    useComposerDraftStore
      .getState()
      .createStandaloneDraftSession(draftId, LOCAL_ENVIRONMENT_ID, THREAD_ID);
    useComposerDraftStore.getState().setPrompt(draftId, "Preserve until server update");
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createProjectlessSnapshot(),
      initialPath: `/draft/${draftId}`,
      configureFixture: (next) => {
        configureStandaloneShortcut(next);
        next.serverConfig = {
          ...next.serverConfig,
          environment: {
            ...next.serverConfig.environment,
            capabilities: { repositoryIdentity: true },
          },
        };
        next.welcome = {
          ...next.welcome,
          environment: {
            ...next.welcome.environment,
            capabilities: { repositoryIdentity: true },
          },
        };
      },
    });
    try {
      await waitForStandaloneComposerText("Preserve until server update");
      (await waitForSendButton()).click();
      await vi.waitFor(() =>
        expect(document.body.textContent).toContain(
          "Update the server to send messages in standalone chats",
        ),
      );
      expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.prompt).toBe(
        "Preserve until server update",
      );
      expect(
        wsRequests.some((body) => body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand),
      ).toBe(false);
      newChatShortcut();
      await waitForLayout();
      expect(Object.keys(useComposerDraftStore.getState().draftThreadsByThreadKey)).toEqual([
        draftId,
      ]);
    } finally {
      await mounted.cleanup();
    }
  });
});
