// This file owns only its feature journeys; the shared module owns fixture lifecycle.
import {
  registerChatViewBrowserHooks,
  chatViewFixture,
  THREAD_ID,
  PROJECT_ID,
  LOCAL_ENVIRONMENT_ID,
  THREAD_REF,
  THREAD_KEY,
  PROJECT_DRAFT_KEY,
  PROJECT_LOGICAL_KEY,
  NOW_ISO,
  type TestFixture,
  rpcHarness,
  wsRequests,
  DEFAULT_VIEWPORT,
  WIDE_FOOTER_VIEWPORT,
  COMPACT_FOOTER_VIEWPORT,
  isoAt,
  createUserMessage,
  createAssistantMessage,
  createSnapshotForTargetUser,
  addThreadToSnapshot,
  serverThreadPath,
  createDraftOnlySnapshot,
  withProjectScripts,
  setDraftThreadWithoutWorktree,
  RUNTIME_TASK_DESCRIPTIONS,
  SUBAGENT_RUNTIME_ID,
  worker,
  waitForLayout,
  editButton,
  buttonWithText,
  queuedSendButtons,
  waitForElement,
  waitForURL,
  waitForComposerEditor,
  waitForComposerMenuItem,
  pressComposerKey,
  pressComposerUndo,
  waitForComposerText,
  setComposerSelectionByTextOffsets,
  selectAllComposerContent,
  forceOnScreenKeyboardMediaQuery,
  waitForSendButton,
  findSendFailureToastTitle,
  findComposerTaskProgressTrigger,
  findComposerTaskProgressPopup,
  findComposerTaskProgressList,
  findComposerTaskProgressScroller,
  findSessionRail,
  expectEmptyScheduledSessionRailTasks,
  waitForServerConfigToApply,
  createDesktopBridgeForChatViewTests,
  mountChatView,
  createSnapshotWithRuntimeTaskProgress,
  createSnapshotWithActiveSubagent,
  createSnapshotWithCrossTurnActiveSubagent,
  createSnapshotWithSavedPlan,
} from "./ChatViewBrowser.shared";
import { scopeThreadRef } from "@cafecode/client-runtime";
import {
  CommandId,
  type DesktopSourceUpdateState,
  EventId,
  MessageId,
  ORCHESTRATION_WS_METHODS,
  OrchestrationDispatchCommandError,
  type OrchestrationReadModel,
  ProviderDriverKind,
  ProviderInstanceId,
  SubagentRuntimeId,
  ThreadId,
  TurnId,
  WS_METHODS,
} from "@cafecode/contracts";
import {
  CLAUDE_RESPONSE_LIMIT_MESSAGE,
  CLAUDE_SHORTER_CONTINUATION_PROMPT,
} from "@cafecode/shared/claudeResponseLimits";
import { createModelCapabilities, createModelSelection } from "@cafecode/shared/model";
import {
  GEMINI_STEER_SETTLEMENT_ACTIVITY_KIND,
  GEMINI_STEER_SUBMISSION_ACTIVITY_KIND,
} from "@cafecode/shared/providerWorkLog";
import { http, HttpResponse } from "msw";
import { describe, expect, it, vi } from "vitest";
import { cdp, page, userEvent } from "vitest/browser";
import { failBrowserWsRpc, type NormalizedWsRpcRequestBody } from "../../test/wsRpcHarness";
import { resetCafeSecretsCapabilityCacheForTests } from "../cafeSecrets/cafeSecretsClient";
import { useComposerDraftStore } from "../composerDraftStore";
import { deskTabKey } from "../deskModel";
import { useDeskStore } from "../deskStore";
import {
  __resetEnvironmentApiOverridesForTests,
  __setEnvironmentApiOverrideForTests,
  readEnvironmentApi,
} from "../environmentApi";
import { updateDevicePreferences } from "../hooks/devicePreferencesState";
import { selectThreadByRef, useStore } from "../store";
import { formatTimestamp } from "../timestampFormat";
import { useUiStateStore } from "../uiStateStore";
import { useTaskAtriumStore } from "./atrium/taskAtriumStore";
import { createChatViewCallerOwner } from "./chatViewCallerOwner.test.fixture";
import { createFollowUpQueuePersistence } from "./chat/followUpQueuePersistence";
import { toastManager } from "./ui/toast";
import { browserInputPoint } from "./nativeInput.browser.fixture";

const cafeSecretSendObservation = vi.hoisted(() => ({
  capture: undefined as ((completion: void | Promise<void>) => void) | undefined,
}));
const cafeSecretQuestionObservation = vi.hoisted(() => ({
  capture: undefined as ((completion: Promise<unknown>) => void) | undefined,
}));
vi.mock("./chat/ComposerAsyncQuestionsPanel", async (importOriginal) => {
  const original = await importOriginal<typeof import("./chat/ComposerAsyncQuestionsPanel")>();
  const { createElement } = await import("react");
  return {
    ...original,
    ComposerAsyncQuestionsPanel: (
      props: import("./chat/ComposerAsyncQuestionsPanel").ComposerAsyncQuestionsPanelProps,
    ) =>
      createElement(original.ComposerAsyncQuestionsPanel, {
        ...props,
        onAnswer: (...args: Parameters<typeof props.onAnswer>) => {
          const completion = props.onAnswer(...args);
          cafeSecretQuestionObservation.capture?.(completion);
          return completion;
        },
      }),
  };
});
vi.mock("./chat/ChatComposer", async (importOriginal) => {
  const original = await importOriginal<typeof import("./chat/ChatComposer")>();
  const { createElement } = await import("react");
  return {
    ...original,
    ChatComposer: (props: import("./chat/ChatComposer").ChatComposerProps) =>
      createElement(original.ChatComposer, {
        ...props,
        onSend: (...args: Parameters<typeof props.onSend>) => {
          // Observe the actual ChatView handler's completion, without changing
          // its input, returned promise, result or error. A prepare RPC receipt
          // alone cannot prove that the remaining send continuation finished.
          const completion = props.onSend(...args);
          cafeSecretSendObservation.capture?.(completion);
          return completion;
        },
      }),
  };
});

const attachmentUploadObservation = vi.hoisted(() => ({
  capture: undefined as
    | ((
        input: Parameters<typeof import("../attachments/fileAttachments").uploadFileAttachment>[0],
        operation: ReturnType<typeof import("../attachments/fileAttachments").uploadFileAttachment>,
      ) => void)
    | undefined,
  hasFailure: false,
  failure: undefined as unknown,
}));
vi.mock("../attachments/fileAttachments", async (importOriginal) => {
  const original = await importOriginal<typeof import("../attachments/fileAttachments")>();
  return {
    ...original,
    uploadFileAttachment: (...args: Parameters<typeof original.uploadFileAttachment>) => {
      // Preserve the real helper's exact arguments and Promise. This observes
      // native fetch/body/decode completion without replacing transport, a
      // response stream, a deadline or the caller's error/result semantics.
      const operation = original.uploadFileAttachment(...args);
      try {
        attachmentUploadObservation.capture?.(args[0], operation);
      } catch (failure) {
        if (!attachmentUploadObservation.hasFailure) {
          attachmentUploadObservation.hasFailure = true;
          attachmentUploadObservation.failure = failure;
        }
      }
      return operation;
    },
  };
});

function configureCrossProviderHandoffFixture(
  nextFixture: TestFixture,
  initialThreadModel: { readonly instanceId: ProviderInstanceId; readonly model: string },
  initialSession: {
    readonly status: "ready" | "running";
    readonly providerInstanceId: ProviderInstanceId;
    readonly providerName: ProviderDriverKind;
  },
): OrchestrationReadModel {
  const baseCodex = nextFixture.serverConfig.providers[0]!;
  const codexInstance = ProviderInstanceId.make("codex");
  const geminiInstance = ProviderInstanceId.make("gemini");
  nextFixture.serverConfig = {
    ...nextFixture.serverConfig,
    settings: {
      ...nextFixture.serverConfig.settings,
      providerInstances: {
        ...nextFixture.serverConfig.settings.providerInstances,
        [codexInstance]: {
          ...nextFixture.serverConfig.settings.providerInstances?.[codexInstance],
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          defaultModel: "gpt-6.2-sol",
        },
        [geminiInstance]: {
          ...nextFixture.serverConfig.settings.providerInstances?.[geminiInstance],
          driver: ProviderDriverKind.make("gemini"),
          enabled: true,
          defaultModel: "gemini-pro-orchestrator-neon",
        },
      },
    },
    providers: [
      {
        ...baseCodex,
        driver: ProviderDriverKind.make("codex"),
        instanceId: codexInstance,
        displayName: "Codex",
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
        models: [
          {
            slug: "gpt-6.2-sol",
            name: "GPT-6.2 Sol",
            isCustom: false,
            capabilities: createModelCapabilities({ optionDescriptors: [] }),
          },
          {
            slug: "gpt-6.3-astra",
            name: "GPT-6.3 Astra",
            isCustom: false,
            capabilities: createModelCapabilities({ optionDescriptors: [] }),
          },
        ],
      },
      {
        driver: ProviderDriverKind.make("gemini"),
        instanceId: geminiInstance,
        displayName: "Gemini",
        enabled: true,
        installed: true,
        version: "1.5.16",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: NOW_ISO,
        models: [
          {
            slug: "gemini-pro-orchestrator-neon",
            name: "Orchestrator (Neon)",
            isCustom: false,
            capabilities: createModelCapabilities({ optionDescriptors: [] }),
          },
          {
            slug: "gemini-flash",
            name: "Gemini Flash",
            isCustom: false,
            capabilities: createModelCapabilities({ optionDescriptors: [] }),
          },
        ],
        slashCommands: [],
        skills: [],
      },
    ],
  };

  const baseSnapshot = createSnapshotForTargetUser({
    targetMessageId: "msg-user-codex-before-switch" as MessageId,
    targetText: "Previous Codex turn",
  });
  return {
    ...baseSnapshot,
    threads: baseSnapshot.threads.map((thread) =>
      thread.id === THREAD_ID
        ? Object.assign({}, thread, {
            modelSelection: initialThreadModel,
            session: {
              ...thread.session!,
              status: initialSession.status,
              providerName: initialSession.providerName,
              providerInstanceId: initialSession.providerInstanceId,
              activeTurnId: null,
              lastError: null,
              updatedAt: isoAt(900),
            },
          })
        : thread,
    ),
  };
}

async function pickModelInComposer(
  owner: ReturnType<typeof createChatViewCallerOwner>,
  instanceId: string,
  modelName: string,
): Promise<void> {
  const trigger = await waitForElement(
    () => document.querySelector<HTMLElement>('[data-chat-provider-model-picker="true"]'),
    "Unable to find composer model picker.",
  );
  await owner.own("picker", () => page.elementLocator(trigger).click());
  const tab = await waitForElement(
    () => document.querySelector<HTMLElement>(`[data-model-picker-provider="${instanceId}"]`),
    `Unable to find provider tab ${instanceId} in model picker.`,
  );
  await owner.own("picker", () => page.elementLocator(tab).click());
  const modelItem = await waitForElement(
    () =>
      Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find((option) =>
        option.textContent?.includes(modelName),
      ) ?? null,
    `Unable to find model ${modelName} in model picker.`,
  );
  await owner.own("picker", () => page.elementLocator(modelItem).click());
}

function findComposerModelPickerElement(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[data-chat-provider-model-picker="true"]');
}

type DispatchedCommandRequest<TType extends string> = NormalizedWsRpcRequestBody & {
  readonly type: TType;
  readonly modelSelection?: { readonly instanceId: string; readonly model: string };
  readonly message?: { readonly messageId: MessageId };
};

function findDispatchedCommands<TType extends "thread.turn.start" | "thread.meta.update">(
  requests: ReadonlyArray<NormalizedWsRpcRequestBody>,
  commandType: TType,
): ReadonlyArray<DispatchedCommandRequest<TType>> {
  return requests.filter(
    (request): request is DispatchedCommandRequest<TType> =>
      request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand && request.type === commandType,
  );
}

describe("ChatView full app (composer)", () => {
  registerChatViewBrowserHooks();

  it("keeps text and files entered after a pending /goal command", async (context) => {
    let release!: () => void;
    const held = new Promise<{ sequence: number }>((resolve) => {
      release = () => resolve({ sequence: 2 });
    });
    let restore: (() => void) | undefined;
    const owner = createChatViewCallerOwner(context, mountChatView, {
      label: "composer-single-workflow",
      beforeDrain: release,
      afterUnmount: () => {
        restore?.();
        __resetEnvironmentApiOverridesForTests();
      },
    });
    await owner.run(async () => {
      await owner.mount({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: MessageId.make("goal-ack-source"),
          targetText: "Current chat",
          history: "essential",
        }),
        configureFixture: (fixture) => {
          fixture.serverConfig = {
            ...fixture.serverConfig,
            providers: fixture.serverConfig.providers.map((entry) => ({
              ...entry,
              runtimeCapabilities: { liveSteer: "unsupported", threadGoals: "supported" },
            })),
          };
        },
        resolveRpc: (body) => (body.type === "thread.goal.set" ? held : undefined),
      });
      const api = readEnvironmentApi(LOCAL_ENVIRONMENT_ID)!;
      const dispatch = api.orchestration.dispatchCommand;
      let receipt: ReturnType<typeof dispatch> | undefined;
      const spy = vi.spyOn(api.orchestration, "dispatchCommand").mockImplementation((command) => {
        const result = owner.own("ack", () => dispatch(command));
        if (command.type === "thread.goal.set") receipt = result;
        return result;
      });
      restore = () => spy.mockRestore();
      __setEnvironmentApiOverrideForTests(LOCAL_ENVIRONMENT_ID, api);
      const editor = page.getByTestId("composer-editor");
      await owner.own("editor", () => waitForComposerEditor());
      await owner.own("draft", () => editor.fill("/goal Finish the report"));
      await owner.own("send", () =>
        page.getByRole("button", { name: "Send message", exact: true }).click(),
      );
      await owner.own("request", () =>
        vi.waitFor(() =>
          expect(wsRequests.find((body) => body.type === "thread.goal.set")).toMatchObject({
            threadId: THREAD_ID,
            objective: "Finish the report",
          }),
        ),
      );
      const newer = "Next instruction";
      owner.assertActive();
      const store = useComposerDraftStore.getState();
      store.setPrompt(THREAD_REF, newer);
      store.setFiles(THREAD_REF, [
        {
          id: "goal-later-file",
          name: "report.txt",
          mimeType: "text/plain",
          sizeBytes: 4,
          environmentId: LOCAL_ENVIRONMENT_ID,
          targetThreadId: THREAD_ID,
          status: "uploading",
        },
      ]);
      await owner.own("draft", () => expect.element(editor).toHaveTextContent(newer));
      // Observe the actual WebSocket round trip, not the server-side release.
      release();
      expect(receipt).toBeDefined();
      await owner.own("receipt", () => receipt!);
      await owner.own("layout", () => waitForLayout());
      expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)).toMatchObject({
        prompt: newer,
        files: [{ id: "goal-later-file" }],
      });
      expect(editor.element().textContent).toBe(newer);
      expect(wsRequests.some((body) => body.type === "thread.turn.start")).toBe(false);
    });
  });

  for (const busy of [false, true]) {
    it(`keeps a failed response's work log anchored and resends exact content only on request (busy=${busy})`, async (context) => {
      let release!: () => void;
      const ack = new Promise<{ sequence: number }>((resolve) => {
        release = () => resolve({ sequence: 20 });
      });
      let restoreDispatch: (() => void) | undefined;
      let acknowledged = false;
      const owner = createChatViewCallerOwner(context, mountChatView, {
        label: "failed-message-resend",
        beforeDrain: () => release(),
        afterUnmount: () => restoreDispatch?.(),
      });
      await owner.run(async () => {
        const failedId = MessageId.make("failed-message-to-resend");
        const failedTurn = TurnId.make("failed-message-turn");
        const laterTurn = TurnId.make("later-message-turn");
        const sourceText = "Review this exact prompt.\nKeep the original content.";
        const imageBase64 =
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6dAAAAABJRU5ErkJggg==";
        worker.use(
          http.get(
            "*/attachments/retry-source-image",
            () =>
              new HttpResponse(
                Uint8Array.from(atob(imageBase64), (c) => c.charCodeAt(0)),
                { headers: { "Content-Type": "image/png" } },
              ),
          ),
        );
        const file = {
          type: "file" as const,
          id: "retry-source-file",
          name: "source.txt",
          mimeType: "text/plain",
          sizeBytes: 12,
        };
        const original = createUserMessage({ id: failedId, text: sourceText, offsetSeconds: 1 });
        const later = createUserMessage({
          id: MessageId.make("later-message"),
          text: "A later message",
          offsetSeconds: 10,
        });
        const base = createSnapshotForTargetUser({
          targetMessageId: failedId,
          targetText: sourceText,
          provider: "claudeAgent",
          history: "essential",
        });
        const snapshot: OrchestrationReadModel = {
          ...base,
          threads: base.threads.map((thread) => ({
            ...thread,
            messages: [
              {
                ...original,
                originatingTurn: { turnId: failedTurn, state: "error" },
                attachments: [
                  {
                    type: "image",
                    id: "retry-source-image",
                    name: "source.png",
                    mimeType: "image/png",
                    sizeBytes: 67,
                  },
                  file,
                ],
              },
              later,
            ],
            latestTurn: {
              turnId: laterTurn,
              state: busy ? "running" : "completed",
              requestedAt: isoAt(10),
              startedAt: isoAt(10),
              completedAt: busy ? null : isoAt(12),
              assistantMessageId: null,
            },
            session: {
              ...thread.session!,
              status: busy ? "running" : "ready",
              activeTurnId: busy ? laterTurn : null,
            },
            activities: [
              {
                id: EventId.make("failed-message-error"),
                turnId: failedTurn,
                kind: "runtime.error",
                tone: "error",
                summary: "Provider error",
                payload: { detail: "Synthetic provider failure" },
                createdAt: isoAt(2),
              },
            ],
          })),
        };
        await owner.mount({
          viewport: WIDE_FOOTER_VIEWPORT,
          snapshot,
          resolveRpc: (body) =>
            body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand
              ? body.type === "thread.turn.start"
                ? ack
                : { sequence: 19 }
              : undefined,
        });
        const api = readEnvironmentApi(LOCAL_ENVIRONMENT_ID)!;
        const dispatch = api.orchestration.dispatchCommand;
        const spy = vi.spyOn(api.orchestration, "dispatchCommand").mockImplementation(function (
          this: typeof api.orchestration,
          ...args
        ) {
          return owner.own("ack", async () => {
            const result = await dispatch.apply(this, args);
            if (args[0].type === "thread.turn.start") acknowledged = true;
            return result;
          });
        });
        restoreDispatch = () => spy.mockRestore();
        await owner.own("editor", () => waitForComposerEditor());
        await owner.own("draft", () =>
          page.getByTestId("composer-editor").fill("Keep my unsent draft"),
        );
        // The message reached the agent; only its response failed. The failure
        // belongs to a response row after the turn's work, not to the bubble.
        await owner.own("controls", () =>
          vi.waitFor(() =>
            expect(
              document.querySelector(`[data-response-failure-turn-id="${failedTurn}"] button`),
            ).not.toBeNull(),
          ),
        );
        const resend = page.elementLocator(
          document.querySelector<HTMLElement>(
            `[data-response-failure-turn-id="${failedTurn}"] button`,
          )!,
        );
        await owner.own("controls", () => expect.element(resend).toBeVisible());
        expect(resend.element().checkVisibility({ checkOpacity: true })).toBe(true);
        expect(resend.element().textContent).toBe("Retry");
        expect(document.body.textContent).toContain("Response stopped with an error");
        expect(
          document.querySelector(`[data-message-id="${failedId}"] [data-message-send-failed]`),
        ).toBeNull();
        expect(
          document.querySelector(`[data-message-id="${failedId}"] [data-message-delivery-status]`),
        ).toBeNull();
        const ids = Array.from(
          document.querySelectorAll<HTMLElement>("[data-timeline-row-id]"),
        ).map((row) => row.dataset.timelineRowId);
        expect(ids.indexOf(`historical-work:${failedTurn}`)).toBeGreaterThan(ids.indexOf(failedId));
        expect(ids.indexOf(`response-failure:${failedTurn}`)).toBeGreaterThan(
          ids.indexOf(`historical-work:${failedTurn}`),
        );
        expect(ids.indexOf(`response-failure:${failedTurn}`)).toBeLessThan(ids.indexOf(later.id));
        const sends = () =>
          wsRequests.filter(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "thread.turn.start",
          );
        expect(sends()).toHaveLength(0);
        if (busy) {
          await owner.own("controls", () => expect.element(resend).toBeDisabled());
          return;
        }
        await owner.own("controls", () => expect.element(resend).toBeEnabled());
        await owner.own("preview", () =>
          page.screenshot({ path: "../../../../.logs/failed-message-resend.png" }),
        );
        await owner.own("send", () => resend.click());
        await owner.own("request", () => vi.waitFor(() => expect(sends()).toHaveLength(1)));
        expect(sends()[0]).toMatchObject({
          type: "thread.turn.start",
          threadId: THREAD_ID,
          message: {
            role: "user",
            text: sourceText,
            attachments: [
              {
                type: "image",
                name: "source.png",
                mimeType: "image/png",
                dataUrl: `data:image/png;base64,${imageBase64}`,
              },
              file,
            ],
          },
        });
        expect(sends()[0]).not.toMatchObject({ message: { messageId: failedId } });
        expect(acknowledged).toBe(false);
        // The saved message stays in history; its failure row now points at
        // the new copy and offers no second retry.
        const failureRow = () =>
          document.querySelector<HTMLElement>(`[data-response-failure-turn-id="${failedTurn}"]`);
        await owner.own("controls", () =>
          vi.waitFor(() => {
            expect(failureRow()?.textContent).toContain("Sent again below");
            expect(failureRow()?.querySelector("button")).toBeNull();
            expect(
              document.querySelector('[data-message-delivery-status="muted"]')?.textContent,
            ).toContain("Sending…");
          }),
        );
        expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt).toBe(
          "Keep my unsent draft",
        );
        expect(page.getByTestId("composer-editor").element().textContent).toBe(
          "Keep my unsent draft",
        );
        release();
        await owner.own("receipt", () => vi.waitFor(() => expect(acknowledged).toBe(true)));
        expect(sends()).toHaveLength(1);
      });
    });
  }

  const createCodexRecoverySnapshot = (uncertain = false): OrchestrationReadModel => {
    const base = createSnapshotWithActiveSubagent();
    const failedAt = new Date().toISOString();
    return {
      ...base,
      threads: base.threads.map((thread) =>
        thread.id !== THREAD_ID
          ? thread
          : {
              ...thread,
              latestTurn: { ...thread.latestTurn!, state: "error", completedAt: failedAt },
              session: {
                ...thread.session!,
                status: "ready",
                activeTurnId: null,
                providerInstanceId: ProviderInstanceId.make("codex"),
                lastError: "Synthetic transient root failure",
                updatedAt: failedAt,
              },
              activities: [
                // Unknown ACK evidence must keep an explicit Stop path even
                // without any observed child. It is not a running-task fact
                // and cannot authorize an automatic resend or countdown.
                ...(uncertain ? [] : thread.activities),
                {
                  id: EventId.make("browser-codex-recovery-waiting"),
                  kind: "runtime.warning",
                  tone: "info",
                  summary: "Recovery waiting",
                  turnId: thread.latestTurn!.turnId,
                  createdAt: failedAt,
                  payload: {
                    recovery: uncertain
                      ? "codex-transient-recovery-uncertain"
                      : "codex-transient-recovery-waiting",
                    providerInstanceId: "codex",
                    subagentRuntimeId: SUBAGENT_RUNTIME_ID,
                    sessionUpdatedAt: failedAt,
                    ...(uncertain
                      ? {}
                      : {
                          retryAttempt: 3,
                          continuationOrdinal: 37,
                          stage: "backoff",
                          retryAt: new Date(Date.parse(failedAt) + 60_000).toISOString(),
                        }),
                  },
                },
              ],
            },
      ),
    };
  };
  const createConnectingStopSnapshot = (runtimeId: string | null): OrchestrationReadModel => {
    const base = createSnapshotForTargetUser({
      targetMessageId: MessageId.make("connecting-stop-target"),
      targetText: "Preserved conversation before provider opening",
      history: "essential",
    });
    return {
      ...base,
      threads: base.threads.map((thread) => ({
        ...thread,
        latestTurn: {
          turnId: TurnId.make("connecting-stop-failed-root"),
          state: "error",
          requestedAt: isoAt(2_000),
          startedAt: isoAt(2_001),
          completedAt: isoAt(2_002),
          assistantMessageId: null,
        },
        session: {
          ...thread.session!,
          providerInstanceId: ProviderInstanceId.make("codex"),
          status: "starting",
          activeTurnId: null,
          subagentRuntimeId: runtimeId,
          updatedAt: isoAt(2_003),
        },
        activities: [],
      })),
    };
  };

  it("keeps connecting Stop and draft ownership independent across two real chat panes", async (context) => {
    const base = createConnectingStopSnapshot(null);
    const first = base.threads[0]!;
    const secondId = ThreadId.make("connecting-stop-other-chat");
    const secondRef = scopeThreadRef(LOCAL_ENVIRONMENT_ID, secondId);
    const firstKey = deskTabKey({ kind: "server", threadRef: THREAD_REF });
    const secondTarget = { kind: "server" as const, threadRef: secondRef };
    const secondKey = deskTabKey(secondTarget);
    const snapshot: OrchestrationReadModel = {
      ...base,
      threads: [
        first,
        {
          ...first,
          id: secondId,
          title: "Other connecting chat",
          messages: [],
          latestTurn: {
            ...first.latestTurn!,
            turnId: TurnId.make("connecting-stop-other-failed-root"),
          },
          session: { ...first.session!, threadId: secondId },
        },
      ],
    };
    let resolveFirst!: (value: { sequence: number }) => void;
    let resolveSecond!: (value: { sequence: number }) => void;
    const firstReply = new Promise<{ sequence: number }>((resolve) => {
      resolveFirst = resolve;
    });
    const secondReply = new Promise<{ sequence: number }>((resolve) => {
      resolveSecond = resolve;
    });
    let firstReleased = false;
    let secondReleased = false;
    const releaseFirst = () => {
      if (firstReleased) return;
      firstReleased = true;
      resolveFirst({ sequence: snapshot.snapshotSequence + 1 });
    };
    const releaseSecond = () => {
      if (secondReleased) return;
      secondReleased = true;
      resolveSecond({ sequence: snapshot.snapshotSequence + 2 });
    };
    let restoreDispatch: (() => void) | undefined;
    let apiOverrideAcquired = false;
    const acknowledged = new Set<ThreadId>();
    const owner = createChatViewCallerOwner(context, mountChatView, {
      label: "composer-opening-stop",
      beforeDrain: () => {
        releaseFirst();
        releaseSecond();
      },
      afterUnmount: () => {
        try {
          restoreDispatch?.();
        } finally {
          if (apiOverrideAcquired) {
            __resetEnvironmentApiOverridesForTests();
            apiOverrideAcquired = false;
          }
        }
      },
    });
    await owner.run(async () => {
      await owner.mount({
        viewport: { ...DEFAULT_VIEWPORT, width: 2100 },
        snapshot,
        resolveRpc: (body) =>
          body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
          body.type === "thread.session.stop"
            ? body.threadId === THREAD_ID
              ? firstReply
              : body.threadId === secondId
                ? secondReply
                : undefined
            : undefined,
      });
      const api = readEnvironmentApi(LOCAL_ENVIRONMENT_ID)!;
      const dispatchCommand = api.orchestration.dispatchCommand;
      const dispatchSpy = vi
        .spyOn(api.orchestration, "dispatchCommand")
        .mockImplementation(function (this: unknown, ...args) {
          // Own the actual wire completion separately from the native click and
          // held response. Releasing a fake reply is not an acknowledgement.
          let completion: ReturnType<typeof dispatchCommand> | undefined;
          const joined = owner.own("ack", () => {
            completion = (async () => {
              const result = await dispatchCommand.apply(this, args);
              if (args[0].type === "thread.session.stop") acknowledged.add(args[0].threadId);
              return result;
            })();
            return completion;
          });
          void joined.then(
            () => undefined,
            () => undefined,
          );
          return completion ?? joined;
        });
      restoreDispatch = () => dispatchSpy.mockRestore();
      __setEnvironmentApiOverrideForTests(LOCAL_ENVIRONMENT_ID, api);
      apiOverrideAcquired = true;
      owner.assertActive();
      const dispatch = useDeskStore.getState().dispatch;
      dispatch({ type: "keepOpen", tabKey: firstKey });
      dispatch({ type: "open", target: secondTarget });
      dispatch({ type: "split", tabKey: secondKey, targetGroupId: "g1", edge: "right" });
      await owner.own("layout", () =>
        vi.waitFor(() =>
          expect(document.querySelectorAll('[data-testid="composer-editor"]')).toHaveLength(2),
        ),
      );
      const secondGroup = Object.values(useDeskStore.getState().desk.groups).find(
        (group) => group.id !== "g1",
      )!;
      const firstPane = page.getByRole("region", { name: "Main chat group", exact: true });
      const secondPane = page.getByRole("region", {
        name: `${secondGroup.name} chat group`,
        exact: true,
      });
      owner.assertActive();
      useComposerDraftStore.getState().setPrompt(THREAD_REF, "Keep first unsent instruction");
      useComposerDraftStore.getState().setPrompt(secondRef, "Keep second unsent instruction");
      await owner.own("prompt", () =>
        expect
          .element(firstPane.getByTestId("composer-editor"))
          .toHaveTextContent("Keep first unsent instruction"),
      );
      await owner.own("prompt", () =>
        expect
          .element(secondPane.getByTestId("composer-editor"))
          .toHaveTextContent("Keep second unsent instruction"),
      );
      const firstStop = firstPane.getByRole("button", { name: "Stop", exact: true });
      const secondStop = secondPane.getByRole("button", { name: "Stop", exact: true });
      await owner.own("controls", () => expect.element(firstStop).toBeEnabled());
      await owner.own("input", () => firstStop.dblClick());
      const stops = () =>
        wsRequests.filter(
          (request) =>
            request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
            request.type === "thread.session.stop",
        );
      await owner.own("request", () =>
        vi.waitFor(() => expect(stops().map((request) => request.threadId)).toEqual([THREAD_ID])),
      );
      await owner.own("controls", () => expect.element(firstStop).toBeDisabled());
      expect(acknowledged.has(THREAD_ID)).toBe(false);
      await owner.own("controls", () => expect.element(secondStop).toBeEnabled());
      await owner.own("input", () => secondStop.click());
      await owner.own("request", () =>
        vi.waitFor(() =>
          expect(stops().map((request) => request.threadId)).toEqual([THREAD_ID, secondId]),
        ),
      );
      await owner.own("controls", () => expect.element(secondStop).toBeDisabled());
      owner.assertActive();
      releaseFirst();
      await owner.own("ack", () =>
        vi.waitFor(() => expect(acknowledged.has(THREAD_ID)).toBe(true)),
      );
      await owner.own("controls", () => expect.element(firstStop).toBeEnabled());
      await owner.own("controls", () => expect.element(secondStop).toBeDisabled());
      expect(acknowledged.has(secondId)).toBe(false);
      expect(stops()).toHaveLength(2);
      expect(
        wsRequests.some(
          (request) =>
            request.type === "thread.turn.start" || request.type === "thread.turn.interrupt",
        ),
      ).toBe(false);
      expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt).toBe(
        "Keep first unsent instruction",
      );
      expect(useComposerDraftStore.getState().getComposerDraft(secondRef)?.prompt).toBe(
        "Keep second unsent instruction",
      );
      owner.assertActive();
      releaseSecond();
      await owner.own("ack", () => vi.waitFor(() => expect(acknowledged.has(secondId)).toBe(true)));
      await owner.own("controls", () => expect.element(secondStop).toBeEnabled());
    });
  });

  it("uses ordinary turn interrupt after the same connecting owner accepts a running root", async (context) => {
    const snapshot = createConnectingStopSnapshot(SUBAGENT_RUNTIME_ID);
    const owner = createChatViewCallerOwner(context, mountChatView, {
      label: "composer-stop-accepted",
    });
    await owner.run(async () => {
      await owner.mount({
        viewport: WIDE_FOOTER_VIEWPORT,
        snapshot,
        resolveRpc: (body) =>
          body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand
            ? { sequence: snapshot.snapshotSequence + 2 }
            : undefined,
      });
      await owner.own("controls", () =>
        expect.element(page.getByRole("button", { name: "Stop", exact: true })).toBeEnabled(),
      );
      const acceptedTurnId = TurnId.make("connecting-stop-accepted-root");
      const source = snapshot.threads[0]!;
      const accepted = {
        ...source,
        latestTurn: {
          ...source.latestTurn!,
          turnId: acceptedTurnId,
          state: "running" as const,
          requestedAt: isoAt(2_004),
          startedAt: isoAt(2_005),
          completedAt: null,
        },
        session: {
          ...source.session!,
          status: "running" as const,
          activeTurnId: acceptedTurnId,
          updatedAt: isoAt(2_005),
        },
        updatedAt: isoAt(2_005),
      };
      owner.assertActive();
      const sequence = snapshot.snapshotSequence + 1;
      chatViewFixture.fixture.snapshot = {
        ...snapshot,
        snapshotSequence: sequence,
        threads: [accepted],
      };
      rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
        kind: "snapshot",
        snapshot: { snapshotSequence: sequence, thread: accepted },
      });
      await owner.own("canonical", () =>
        vi.waitFor(() => {
          expect(selectThreadByRef(useStore.getState(), THREAD_REF)?.session?.activeTurnId).toBe(
            acceptedTurnId,
          );
          expect(
            selectThreadByRef(useStore.getState(), THREAD_REF)?.session?.subagentRuntimeId,
          ).toBe(SUBAGENT_RUNTIME_ID);
        }),
      );
      const stop = page.getByRole("button", { name: "Stop generation", exact: true });
      await owner.own("controls", () => expect.element(stop).toBeEnabled());
      await owner.own("input", () => stop.click());
      await owner.own("request", () =>
        vi.waitFor(() => {
          const commands = wsRequests.filter(
            (request) => request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand,
          );
          expect(commands.filter((request) => request.type === "thread.turn.interrupt")).toEqual([
            expect.objectContaining({ threadId: THREAD_ID, turnId: acceptedTurnId }),
          ]);
          expect(
            commands.some(
              (request) =>
                request.type === "thread.session.stop" || request.type === "thread.turn.start",
            ),
          ).toBe(false);
        }),
      );
    });
  });

  it("keeps an accepted preparation Stop disabled without a live session or losing the draft", async (context) => {
    const base = createConnectingStopSnapshot(null);
    const failedRoot = base.threads[0]!.latestTurn!.turnId;
    const marker = (
      intent: number,
      phase: "preparing" | "uncertain" | "retired",
      sequence: number,
    ) => ({
      id: EventId.make(`server:codex-preparation:${intent}:0:${phase}`),
      kind: "runtime.warning" as const,
      tone: "info" as const,
      summary: "Synthetic session preparation",
      turnId: failedRoot,
      createdAt: isoAt(2_004 + sequence),
      sequence,
      payload: {
        recovery: "codex-transient-preparation",
        phase,
        recoveryIntentSequence: intent,
        sourceEventSequence: 41,
        preparationSequence: 0,
        observedWaits: 0,
      },
    });
    const initialMarker = marker(42, "preparing", 43);
    const source = {
      ...base.threads[0]!,
      // The old native context has already retired, while its separately
      // budgeted preparation still owns opening. A session-derived spinner
      // must not be required for the human's durable Stop control.
      session: null,
      activities: [initialMarker],
    };
    const snapshot: OrchestrationReadModel = {
      ...base,
      snapshotSequence: 44,
      threads: [source],
    };
    let resolveStop!: (value: { sequence: number }) => void;
    const stopReply = new Promise<{ sequence: number }>((resolve) => {
      resolveStop = resolve;
    });
    let released = false;
    const releaseStop = () => {
      if (released) return;
      released = true;
      resolveStop({ sequence: 45 });
    };
    let restoreDispatch: (() => void) | undefined;
    let apiOverrideAcquired = false;
    let acknowledged = false;
    const owner = createChatViewCallerOwner(context, mountChatView, {
      label: "composer-preparation-stop",
      beforeDrain: releaseStop,
      afterUnmount: () => {
        try {
          restoreDispatch?.();
        } finally {
          if (apiOverrideAcquired) {
            __resetEnvironmentApiOverridesForTests();
            apiOverrideAcquired = false;
          }
        }
      },
    });
    await owner.run(async () => {
      await owner.mount({
        viewport: WIDE_FOOTER_VIEWPORT,
        snapshot,
        resolveRpc: (body) =>
          body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
          body.type === "thread.session.stop" &&
          body.threadId === THREAD_ID
            ? stopReply
            : undefined,
      });
      const api = readEnvironmentApi(LOCAL_ENVIRONMENT_ID)!;
      const dispatchCommand = api.orchestration.dispatchCommand;
      const dispatchSpy = vi
        .spyOn(api.orchestration, "dispatchCommand")
        .mockImplementation(function (this: unknown, ...args) {
          // Retain the original wire completion. Resolving the held response
          // alone does not establish that the Stop acknowledgement arrived.
          let completion: ReturnType<typeof dispatchCommand> | undefined;
          const joined = owner.own("ack", () => {
            completion = (async () => {
              const result = await dispatchCommand.apply(this, args);
              if (args[0].type === "thread.session.stop") acknowledged = true;
              return result;
            })();
            return completion;
          });
          void joined.then(
            () => undefined,
            () => undefined,
          );
          return completion ?? joined;
        });
      restoreDispatch = () => dispatchSpy.mockRestore();
      __setEnvironmentApiOverrideForTests(LOCAL_ENVIRONMENT_ID, api);
      apiOverrideAcquired = true;
      owner.assertActive();
      useComposerDraftStore.getState().setPrompt(THREAD_REF, "Keep this unsent preparation draft");
      const editor = page.getByTestId("composer-editor");
      const stop = page.getByRole("button", { name: "Stop recovery", exact: true });
      await owner.own("prompt", () =>
        expect.element(editor).toHaveTextContent("Keep this unsent preparation draft"),
      );
      await owner.own("controls", () => expect.element(stop).toBeEnabled());
      await owner.own("input", () => stop.dblClick());
      const commands = () =>
        wsRequests.filter((request) => request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand);
      await owner.own("request", () =>
        vi.waitFor(() =>
          expect(commands()).toEqual([
            expect.objectContaining({ type: "thread.session.stop", threadId: THREAD_ID }),
          ]),
        ),
      );
      expect(acknowledged).toBe(false);
      await owner.own("controls", () => expect.element(stop).toBeDisabled());
      owner.assertActive();
      releaseStop();
      await owner.own("ack", () => vi.waitFor(() => expect(acknowledged).toBe(true)));
      await owner.own("controls", () => expect.element(stop).toBeDisabled());

      const publish = (activities: typeof source.activities, sequence: number) => {
        owner.assertActive();
        const thread = { ...source, activities };
        chatViewFixture.fixture.snapshot = {
          ...snapshot,
          snapshotSequence: sequence,
          threads: [thread],
        };
        rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
          kind: "snapshot",
          snapshot: { snapshotSequence: sequence, thread },
        });
      };
      // Progress for this same preparation cannot reopen an accepted Stop.
      // The marker remains observational and does not attest native closure.
      publish([initialMarker, marker(42, "uncertain", 46)], 47);
      await owner.own("canonical", () =>
        vi.waitFor(() => {
          const current = selectThreadByRef(useStore.getState(), THREAD_REF);
          expect(current?.session).toBeNull();
          expect(current?.activities.at(-1)?.id).toBe("server:codex-preparation:42:0:uncertain");
        }),
      );
      await owner.own("controls", () => expect.element(stop).toBeDisabled());
      expect(commands()).toHaveLength(1);

      const retired = marker(42, "retired", 48);
      publish([initialMarker, retired], 49);
      await owner.own("controls", () => expect.element(stop).not.toBeInTheDocument());
      // A distinct current intent supplies its own usable Stop; the prior
      // accepted intent must not permanently disable controls for this chat.
      publish([initialMarker, retired, marker(50, "preparing", 51)], 52);
      await owner.own("controls", () => expect.element(stop).toBeEnabled());
      await owner.own("prompt", () =>
        expect.element(editor).toHaveTextContent("Keep this unsent preparation draft"),
      );
      expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt).toBe(
        "Keep this unsent preparation draft",
      );
      expect(commands()).toEqual([
        expect.objectContaining({ type: "thread.session.stop", threadId: THREAD_ID }),
      ]);
    });
  });
  it.each(["light", "dark"] as const)(
    "uses only a compact notice for exact pending recovery without dismissing failures in %s mode",
    async (theme) => {
      localStorage.setItem("cafe-code:theme", theme);
      const base = createCodexRecoverySnapshot();
      const source = base.threads[0]!;
      const failure = source.session!.lastError!;
      const snapshot: OrchestrationReadModel = {
        ...base,
        threads: [
          {
            ...source,
            activities: [
              {
                id: EventId.make("pending-recovery-root-error"),
                kind: "runtime.error",
                tone: "error",
                summary: "Runtime error",
                turnId: source.latestTurn!.turnId,
                payload: { message: failure },
                createdAt: source.session!.updatedAt,
              },
              ...source.activities,
            ],
          },
        ],
      };
      const toastSpy = vi.spyOn(toastManager, "add");
      const mounted = await mountChatView({
        viewport: WIDE_FOOTER_VIEWPORT,
        snapshot,
        resolveRpc: (body) =>
          body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
          body.type === "thread.turn.start"
            ? failBrowserWsRpc(
                new OrchestrationDispatchCommandError({ message: "Manual send rejected" }),
              )
            : undefined,
      });
      const errorBanner = () =>
        Array.from(document.querySelectorAll<HTMLElement>('[data-slot="alert"]')).find((element) =>
          element.textContent?.includes(failure),
        ) ?? null;
      const publish = (recovery: string, ownerPatch: Record<string, unknown> = {}) => {
        const previous = chatViewFixture.fixture.snapshot.threads[0]!;
        const sequence = chatViewFixture.fixture.snapshot.snapshotSequence + 1;
        const marker = source.activities.at(-1)!;
        const thread = {
          ...previous,
          activities: [
            ...previous.activities,
            {
              ...marker,
              id: EventId.make(`notification-${sequence}`),
              sequence,
              payload: { ...(marker.payload as object), recovery, ...ownerPatch },
            },
          ],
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
        return `notification-${sequence}`;
      };
      try {
        await waitForComposerEditor();
        await vi.waitFor(() => {
          expect(
            document.querySelector('[data-codex-recovery-notice="true"]')?.textContent,
          ).toContain("Reconnecting");
          expect(errorBanner()).toBeNull();
          expect(
            [...document.querySelectorAll("[data-work-log]")]
              .map((node) => node.textContent)
              .join(" "),
          ).toContain("Provider error");
        });
        expect(toastSpy.mock.calls.some(([options]) => options.description === failure)).toBe(
          false,
        );
        expect(selectThreadByRef(useStore.getState(), THREAD_REF)?.error).toBe(failure);
        expect(selectThreadByRef(useStore.getState(), THREAD_REF)?.latestTurn).toEqual(
          source.latestTurn,
        );

        // A foreign marker must not retire the current owner's compact wait.
        publish("codex-transient-recovery-uncertain", { providerInstanceId: "foreign-account" });
        await waitForLayout();
        expect(errorBanner()).toBeNull();

        // Uncertain, cancelled and terminal recovery preserve the canonical
        // failure, but never restore its private prose as a popup.
        for (const recovery of [
          "codex-transient-recovery-uncertain",
          "codex-transient-recovery-cancelled",
          "codex-transient-root-failed",
        ]) {
          const markerId = publish(recovery);
          await vi.waitFor(() => {
            // Absence alone is immediate now. Bind each assertion to its
            // actual received snapshot before advancing to the next one.
            expect(
              selectThreadByRef(useStore.getState(), THREAD_REF)?.activities.some(
                (activity) => activity.id === markerId,
              ),
            ).toBe(true);
            expect(errorBanner()).toBeNull();
          });
          expect(selectThreadByRef(useStore.getState(), THREAD_REF)?.error).toBe(failure);
          const waitingMarkerId = publish("codex-transient-recovery-waiting");
          await vi.waitFor(() => {
            expect(
              selectThreadByRef(useStore.getState(), THREAD_REF)?.activities.some(
                (activity) => activity.id === waitingMarkerId,
              ),
            ).toBe(true);
            expect(errorBanner()).toBeNull();
          });
        }

        // A rejected new manual send remains a separate, visible occurrence
        // even while the failed provider root still has a pending recovery.
        // The unsent message owns it; the provider failure is left untouched.
        useComposerDraftStore.getState().setPrompt(THREAD_REF, "A new manual direction");
        (await waitForSendButton()).click();
        await vi.waitFor(() => {
          const status = document.querySelector<HTMLElement>(
            '[data-message-delivery-status="error"]',
          );
          expect(status?.textContent).toContain("Not sent");
          expect(findSendFailureToastTitle()).toBeNull();
          expect(errorBanner()).toBeNull();
          expect(
            Array.from(document.querySelectorAll<HTMLElement>('[data-slot="alert"]')).some(
              (element) => element.textContent?.includes("Failed to send message."),
            ),
          ).toBe(false);
        });
        expect(
          selectThreadByRef(useStore.getState(), THREAD_REF)?.activities.some(
            (activity) => activity.id === "pending-recovery-root-error",
          ),
        ).toBe(true);
      } finally {
        toastSpy.mockRestore();
        await mounted.cleanup();
      }
    },
  );
  it.each([false, true])(
    "keeps terminal-root recovery Stop independent from input with rail docked=%s",
    async (docked) => {
      const snapshot = createCodexRecoverySnapshot();
      const mounted = await mountChatView({
        viewport: WIDE_FOOTER_VIEWPORT,
        snapshot,
        resolveRpc: (body) =>
          body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand
            ? { sequence: snapshot.snapshotSequence + 1 }
            : undefined,
      });
      try {
        await waitForComposerEditor();
        if (docked) {
          await page.getByRole("button", { name: /^1 active subagent\. Show task list$/i }).click();
          await page.getByRole("button", { name: "Show on the side", exact: true }).click();
        }
        useComposerDraftStore.getState().setPrompt(THREAD_REF, "Keep this unsent instruction");
        const stop = page.getByRole("button", {
          name: "Stop recovery and running agents",
          exact: true,
        });
        await expect.element(stop).toBeVisible();
        const notice = document.querySelector<HTMLElement>('[data-codex-recovery-notice="true"]')!;
        expect(document.querySelectorAll('[data-codex-recovery-notice="true"]')).toHaveLength(1);
        expect(notice.textContent).toContain("Reconnecting");
        expect(notice.textContent).toContain("1 agent active");
        expect(notice.textContent).toMatch(/Retry #37 in \d+s/u);
        if (docked) expect(findSessionRail()?.contains(notice)).toBe(true);
        await stop.click();
        await vi.waitFor(() => {
          const actions = wsRequests.filter(
            (request) => request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand,
          );
          expect(actions.filter((action) => action.type === "thread.session.stop")).toHaveLength(1);
          expect(
            actions.some(
              (action) =>
                action.type === "thread.turn.start" || action.type === "thread.turn.interrupt",
            ),
          ).toBe(false);
        });
        expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt).toBe(
          "Keep this unsent instruction",
        );
        expect(selectThreadByRef(useStore.getState(), THREAD_REF)?.latestTurn).toEqual(
          snapshot.threads[0]!.latestTurn,
        );
      } finally {
        await mounted.cleanup();
      }
    },
  );
  it("allows a new manual turn while terminal-root recovery is waiting", async () => {
    const snapshot = createCodexRecoverySnapshot();
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot,
      resolveRpc: (body) =>
        body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand
          ? { sequence: snapshot.snapshotSequence + 1 }
          : undefined,
    });
    try {
      await waitForComposerEditor();
      useComposerDraftStore.getState().setPrompt(THREAD_REF, "Change direction instead");
      await expect
        .element(
          page.getByRole("button", { name: "Stop recovery and running agents", exact: true }),
        )
        .toBeVisible();
      const send = await waitForSendButton();
      expect(send.disabled).toBe(false);
      send.click();
      await vi.waitFor(() => {
        const turn = wsRequests.find(
          (request) =>
            request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
            request.type === "thread.turn.start",
        );
        expect(turn?.message).toMatchObject({ text: "Change direction instead" });
        expect(wsRequests.some((request) => request.type === "thread.session.stop")).toBe(false);
      });
    } finally {
      await mounted.cleanup();
    }
  });
  it("keeps unknown continuation ACK stoppable without claiming an active task or retry", async () => {
    const snapshot = createCodexRecoverySnapshot(true);
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot,
      resolveRpc: (body) =>
        body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand
          ? { sequence: snapshot.snapshotSequence + 1 }
          : undefined,
    });
    try {
      await waitForComposerEditor();
      useComposerDraftStore.getState().setPrompt(THREAD_REF, "Keep this unsubmitted prompt");
      const stop = page.getByRole("button", {
        name: "Stop recovery and running agents",
        exact: true,
      });
      await expect.element(stop).toBeVisible();
      const notice = document.querySelector<HTMLElement>('[data-codex-recovery-notice="true"]')!;
      expect(notice.textContent).toContain("Needs reconciliation");
      expect(notice.textContent).not.toMatch(/Retry in|agent active|agents active/u);
      await stop.click();
      await vi.waitFor(() => {
        const actions = wsRequests.filter(
          (request) => request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand,
        );
        expect(actions.filter((action) => action.type === "thread.session.stop")).toHaveLength(1);
        expect(actions.some((action) => action.type === "thread.turn.start")).toBe(false);
      });
      expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt).toBe(
        "Keep this unsubmitted prompt",
      );
      expect(selectThreadByRef(useStore.getState(), THREAD_REF)?.latestTurn).toEqual(
        snapshot.threads[0]!.latestTurn,
      );
    } finally {
      await mounted.cleanup();
    }
  });
  const responseLimitSelection = createModelSelection(
    ProviderInstanceId.make("claudeAgent"),
    "claude-opus-4-8",
    [{ id: "effort", value: "max" }],
  );
  const createResponseLimitSnapshot = (
    history: "full" | "essential" = "full",
  ): OrchestrationReadModel => {
    const base = createSnapshotForTargetUser({
      targetMessageId: MessageId.make("response-limit-request"),
      targetText: "Existing work",
      history,
      provider: "claudeAgent",
      runtimeMode: "full-access",
      sessionStatus: "error",
    });
    return {
      ...base,
      threads: base.threads.map((thread) => ({
        ...thread,
        modelSelection: responseLimitSelection,
        latestTurn: {
          turnId: "response-limit-failed-turn" as TurnId,
          state: "error" as const,
          requestedAt: isoAt(1),
          startedAt: isoAt(2),
          completedAt: isoAt(3200),
          assistantMessageId: null,
        },
        session: {
          ...thread.session!,
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          subagentRuntimeId: "c5278b1d-70a1-4b9f-9741-0ed1d8dbe9f2",
          lastError: CLAUDE_RESPONSE_LIMIT_MESSAGE,
          updatedAt: isoAt(3200),
        },
      })),
    };
  };
  const configureResponseLimitFixture = (nextFixture: TestFixture) => {
    nextFixture.serverConfig = {
      ...nextFixture.serverConfig,
      providers: [
        ...nextFixture.serverConfig.providers,
        {
          driver: ProviderDriverKind.make("claudeAgent"),
          instanceId: ProviderInstanceId.make("claudeAgent"),
          enabled: true,
          installed: true,
          version: "2.1.288",
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: NOW_ISO,
          models: [
            {
              slug: responseLimitSelection.model,
              name: "Claude Opus 4.8",
              isCustom: false,
              capabilities: createModelCapabilities({
                optionDescriptors: [
                  {
                    id: "effort",
                    label: "Effort",
                    type: "select",
                    currentValue: "high",
                    options: [
                      { id: "high", label: "High", isDefault: true },
                      { id: "max", label: "Max" },
                    ],
                  },
                ],
              }),
            },
          ],
          slashCommands: [],
          skills: [],
        },
      ],
    };
  };

  for (const supportsUnanswered of [true, false]) {
    it(`keeps explicit question dispositions capability-bound without stopping work (supported: ${supportsUnanswered})`, async (context) => {
      const base = createSnapshotForTargetUser({
        targetMessageId: MessageId.make("claude-unanswered-request"),
        targetText: "Continue the current work",
        provider: "claudeAgent",
        sessionStatus: "running",
        history: "essential",
      });
      const question = (label: string) => ({
        id: `Question ${label}`,
        header: label,
        question: `Question ${label}`,
        options: [{ label, description: label }],
        multiSelect: true,
      });
      const snapshot: OrchestrationReadModel = {
        ...base,
        threads: base.threads.map((thread) => ({
          ...thread,
          modelSelection: responseLimitSelection,
          activities: [
            {
              id: EventId.make("claude-unanswered-pending"),
              createdAt: NOW_ISO,
              kind: "user-input.requested",
              tone: "info",
              summary: "Claude has questions",
              turnId: thread.latestTurn?.turnId ?? null,
              payload: {
                requestId: "claude-unanswered-pending",
                isBlocking: true,
                ...(supportsUnanswered ? { supportsUnanswered: true } : {}),
                questions: [
                  question("First choice"),
                  question("Second choice"),
                  question("Last choice"),
                ],
              },
            },
          ],
        })),
      };
      let releaseReply!: () => void;
      const reply = new Promise<{ sequence: number }>((resolve) => {
        releaseReply = () => resolve({ sequence: snapshot.snapshotSequence + 1 });
      });
      let restoreDispatch: (() => void) | undefined;
      let overrideAcquired = false;
      const owner = createChatViewCallerOwner(context, mountChatView, {
        label: "composer-unanswered",
        beforeDrain: () => releaseReply(),
        afterUnmount: () => {
          try {
            restoreDispatch?.();
          } finally {
            if (overrideAcquired) __resetEnvironmentApiOverridesForTests();
          }
        },
      });
      await owner.run(async () => {
        await owner.mount({
          viewport: DEFAULT_VIEWPORT,
          snapshot,
          configureFixture: configureResponseLimitFixture,
          resolveRpc: (body) =>
            body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
            body.type === "thread.user-input.respond"
              ? reply
              : undefined,
        });
        const api = readEnvironmentApi(LOCAL_ENVIRONMENT_ID)!;
        const dispatch = api.orchestration.dispatchCommand;
        const spy = vi.spyOn(api.orchestration, "dispatchCommand").mockImplementation(function (
          this: unknown,
          ...args
        ) {
          let completion: ReturnType<typeof dispatch> | undefined;
          // Join the actual held wire operation before shared RPC/store reset,
          // including when the native action or the enclosing test times out.
          const joined = owner.own("ack", () => {
            completion = dispatch.apply(this, args);
            return completion;
          });
          void joined.catch(() => undefined);
          return completion ?? joined;
        });
        restoreDispatch = () => spy.mockRestore();
        __setEnvironmentApiOverrideForTests(LOCAL_ENVIRONMENT_ID, api);
        overrideAcquired = true;
        useComposerDraftStore.getState().setPrompt(THREAD_REF, "Keep this independent draft");
        await owner.own("controls", () =>
          expect.element(page.getByText("Question First choice", { exact: true })).toBeVisible(),
        );
        if (!supportsUnanswered) {
          await owner.own("controls", () =>
            expect
              .element(page.getByRole("button", { name: "Skip", exact: true }))
              .not.toBeInTheDocument(),
          );
          await owner.own("controls", () =>
            expect
              .element(page.getByRole("button", { name: "Dismiss", exact: true }))
              .not.toBeInTheDocument(),
          );
        }
        await owner.own("input", () =>
          page.getByRole("button", { name: "1 First choice", exact: true }).click(),
        );
        await owner.own("input", () =>
          supportsUnanswered
            ? page.getByRole("button", { name: "Skip", exact: true }).click()
            : page.getByRole("button", { name: /^Next(?: question)?$/ }).click(),
        );
        await owner.own("controls", () =>
          expect.element(page.getByText("Question Second choice", { exact: true })).toBeVisible(),
        );
        expect(
          wsRequests.filter((request) => request.type === "thread.user-input.respond"),
        ).toHaveLength(0);
        await owner.own("input", () =>
          page.getByRole("button", { name: "1 Second choice", exact: true }).click(),
        );
        await owner.own("input", () =>
          page.getByRole("button", { name: /^Next(?: question)?$/ }).click(),
        );
        await owner.own("controls", () =>
          expect.element(page.getByText("Question Last choice", { exact: true })).toBeVisible(),
        );
        if (supportsUnanswered) {
          await owner.own("input", () =>
            page.getByRole("button", { name: "Dismiss", exact: true }).click(),
          );
          await owner.own("controls", () =>
            expect
              .element(page.getByRole("button", { name: "Dismiss", exact: true }))
              .toBeDisabled(),
          );
          await owner.own("controls", () =>
            expect.element(page.getByRole("button", { name: "Skip", exact: true })).toBeDisabled(),
          );
        } else {
          await owner.own("input", () =>
            page.getByRole("button", { name: "1 Last choice", exact: true }).click(),
          );
          await owner.own("input", () =>
            // The responsive footer uses the same native submit control with
            // either its compact or expanded accessible label.
            page.getByRole("button", { name: /^Submit(?: answers)?$/ }).click(),
          );
        }
        await owner.own("request", () =>
          vi.waitFor(() =>
            expect(
              wsRequests.filter((request) => request.type === "thread.user-input.respond"),
            ).toHaveLength(1),
          ),
        );
        const response = wsRequests.find(
          (request) => request.type === "thread.user-input.respond",
        )!;
        expect(response).toMatchObject({
          threadId: THREAD_ID,
          requestId: "claude-unanswered-pending",
          answers: supportsUnanswered
            ? { "Question Second choice": ["Second choice"] }
            : {
                "Question First choice": ["First choice"],
                "Question Second choice": ["Second choice"],
                "Question Last choice": ["Last choice"],
              },
        });
        if (supportsUnanswered)
          expect(response.unanswered).toEqual({
            "Question First choice": "skipped",
            "Question Last choice": "dismissed",
          });
        else expect(response).not.toHaveProperty("unanswered");
        expect(
          wsRequests.some((request) =>
            [
              "thread.turn.interrupt",
              "thread.session.stop",
              "thread.turn.start",
              "thread.turn.steer",
            ].includes(String(request.type)),
          ),
        ).toBe(false);
        expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt).toBe(
          "Keep this independent draft",
        );
        releaseReply();
      });
    });
  }

  const readComposerCaretText = (editor: HTMLElement) => {
    const selection = editor.ownerDocument.getSelection();
    expect(editor.isConnected).toBe(true);
    expect(editor.ownerDocument.activeElement).toBe(editor);
    expect(selection?.rangeCount).toBe(1);
    const range = selection!.getRangeAt(0);
    expect(range.collapsed).toBe(true);
    expect(editor.contains(range.startContainer)).toBe(true);
    expect(editor.contains(range.endContainer)).toBe(true);

    // Cloning and adjusting these detached ranges only reads the native
    // caret's extent. Never rewrite the live Selection to manufacture the
    // preparation readiness that the ordinary replacement needs to observe.
    const beforeCaret = range.cloneRange();
    beforeCaret.selectNodeContents(editor);
    beforeCaret.setEnd(range.endContainer, range.endOffset);
    const afterCaret = range.cloneRange();
    afterCaret.selectNodeContents(editor);
    afterCaret.setStart(range.endContainer, range.endOffset);
    return { beforeCaret: beforeCaret.toString(), afterCaret: afterCaret.toString() };
  };

  const assertResponseLimitComposerReady = (editor: HTMLElement) => {
    expect(
      useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt ?? "",
      "Response-limit composer draft is not committed.",
    ).toBe(CLAUDE_SHORTER_CONTINUATION_PROMPT);
    expect(editor.textContent, "Response-limit composer DOM text is not committed.").toBe(
      CLAUDE_SHORTER_CONTINUATION_PROMPT,
    );
    expect(
      readComposerCaretText(editor),
      "Response-limit composer caret has not committed at the prepared prompt's end.",
    ).toEqual({ beforeCaret: CLAUDE_SHORTER_CONTINUATION_PROMPT, afterCaret: "" });
  };

  it("rejects shorter-response replacement readiness before text and native end-caret commitment", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createResponseLimitSnapshot(),
      configureFixture: configureResponseLimitFixture,
    });
    try {
      const editor = await waitForComposerEditor();
      expect(() => assertResponseLimitComposerReady(editor)).toThrow(
        "Response-limit composer draft is not committed.",
      );
      const prepare = page.getByRole("button", { name: "Prepare shorter response" });
      await expect.element(prepare).toBeEnabled();
      await prepare.click();
      await waitForComposerText(CLAUDE_SHORTER_CONTINUATION_PROMPT);
      await vi.waitFor(() => assertResponseLimitComposerReady(editor));

      // One real navigation action leaves the committed text and focus
      // intact but moves the caret inside it. The readiness gate must refuse
      // that state rather than treating activeElement as selection evidence.
      await userEvent.keyboard("{ArrowLeft}");
      await vi.waitFor(() =>
        expect(readComposerCaretText(editor)).toEqual({
          beforeCaret: CLAUDE_SHORTER_CONTINUATION_PROMPT.slice(0, -1),
          afterCaret: CLAUDE_SHORTER_CONTINUATION_PROMPT.slice(-1),
        }),
      );
      expect(editor.textContent).toBe(CLAUDE_SHORTER_CONTINUATION_PROMPT);
      expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt).toBe(
        CLAUDE_SHORTER_CONTINUATION_PROMPT,
      );
      expect(() => assertResponseLimitComposerReady(editor)).toThrow(
        "Response-limit composer caret has not committed at the prepared prompt's end.",
      );
      expect(
        wsRequests.filter((request) => request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand),
      ).toHaveLength(0);
    } finally {
      await mounted.cleanup();
    }
  });

  it.each([DEFAULT_VIEWPORT, COMPACT_FOOTER_VIEWPORT])(
    "prepares an editable Claude shorter response at $name width and submits only through normal Send",
    async (viewport) => {
      const mounted = await mountChatView({
        viewport,
        snapshot: createResponseLimitSnapshot(),
        configureFixture: configureResponseLimitFixture,
        resolveRpc: (body) =>
          body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand ? { sequence: 2 } : undefined,
      });
      try {
        const editor = await waitForComposerEditor();
        const prepare = page.getByRole("button", { name: "Prepare shorter response" });
        await expect.element(prepare).toBeEnabled();
        const settingsBefore = useComposerDraftStore.getState().getComposerDraft(THREAD_REF);
        await prepare.click();
        await waitForComposerText(CLAUDE_SHORTER_CONTINUATION_PROMPT);
        // Preparation writes the store before its controlled Lexical text
        // and queued native caret commit. Playwright fill selects the DOM
        // contents before a separate native insertText call, so mere focus
        // cannot qualify the preceding preparation's selection ownership.
        await vi.waitFor(() => assertResponseLimitComposerReady(editor));
        await expect.element(prepare).toBeDisabled();
        // A second stale click cannot prepare or submit another copy.
        (prepare.element() as HTMLButtonElement).click();
        expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)).toMatchObject({
          prompt: CLAUDE_SHORTER_CONTINUATION_PROMPT,
          modelSelectionByProvider: settingsBefore?.modelSelectionByProvider ?? {},
          activeProvider: settingsBefore?.activeProvider ?? null,
        });
        expect(selectThreadByRef(useStore.getState(), THREAD_REF)?.error).toBe(
          CLAUDE_RESPONSE_LIMIT_MESSAGE,
        );
        expect(
          wsRequests.filter((request) => request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand),
        ).toHaveLength(0);
        const rect = prepare.element().getBoundingClientRect();
        expect(rect.left).toBeGreaterThanOrEqual(0);
        expect(rect.right).toBeLessThanOrEqual(viewport.width);
        await page
          .getByTestId("composer-editor")
          .fill("Give a concise answer from the existing work.");
        // Observe the exact replacement through both committed surfaces
        // before the original Send gesture. Concatenation must fail here;
        // never repair it with another fill, forced selection or store write.
        await vi.waitFor(() => {
          expect(editor.textContent).toBe("Give a concise answer from the existing work.");
          expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt).toBe(
            "Give a concise answer from the existing work.",
          );
        });
        (await waitForSendButton()).click();
        await vi.waitFor(() => {
          const commands = wsRequests.filter(
            (request) => request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand,
          );
          expect(commands).toHaveLength(1);
          expect(commands[0]).toMatchObject({
            type: "thread.turn.start",
            threadId: THREAD_ID,
            message: { text: "Give a concise answer from the existing work.", attachments: [] },
            modelSelection: responseLimitSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
          });
        });
      } finally {
        await mounted.cleanup();
      }
    },
  );

  it.each([
    "draft",
    "file",
    "image",
    "queue edit",
    "approval",
    "question",
    "account",
    "error",
    "new turn",
  ] as const)(
    "rejects a stale Claude shorter-response click after %s replacement",
    async (state) => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createResponseLimitSnapshot("essential"),
        configureFixture: configureResponseLimitFixture,
      });
      try {
        await waitForComposerEditor();
        const prepare = page.getByRole("button", { name: "Prepare shorter response" });
        await expect.element(prepare).toBeEnabled();
        const staleButton = prepare.element() as HTMLButtonElement;
        if (state === "draft") {
          useComposerDraftStore.getState().setPrompt(THREAD_REF, "My unsent draft");
        } else if (state === "file") {
          useComposerDraftStore.getState().setFiles(THREAD_REF, [
            {
              id: "unsent-file",
              environmentId: LOCAL_ENVIRONMENT_ID,
              targetThreadId: THREAD_ID,
              name: "draft.txt",
              mimeType: "text/plain",
              sizeBytes: 1,
              status: "failed",
              error: "Synthetic unavailable upload",
            },
          ]);
        } else if (state === "image") {
          useComposerDraftStore.getState().addImages(THREAD_REF, [
            {
              id: "unsent-image",
              type: "image",
              name: "draft.png",
              mimeType: "image/png",
              sizeBytes: 1,
              previewUrl: "data:image/png;base64,eA==",
              file: new File(["x"], "draft.png", { type: "image/png" }),
            },
          ]);
        } else if (state === "queue edit") {
          expect(
            useComposerDraftStore.getState().beginQueueEdit(THREAD_REF, "queued-edit", {
              prompt: "",
              images: [],
              files: [],
              modelSelection: responseLimitSelection,
            }),
          ).toBe(true);
        } else if (state === "approval" || state === "question") {
          const activity: OrchestrationReadModel["threads"][number]["activities"][number] = {
            id: EventId.make(`response-limit-new-${state}`),
            kind: state === "approval" ? "approval.requested" : "user-input.requested",
            tone: "info",
            summary: "Synthetic pending decision",
            turnId: "response-limit-failed-turn" as TurnId,
            createdAt: isoAt(3201),
            payload: {
              requestId: `response-limit-${state}`,
              ...(state === "approval"
                ? { requestKind: "command" }
                : {
                    isBlocking: true,
                    questions: [
                      {
                        id: "choice",
                        header: "Choice",
                        question: "Choose a direction",
                        options: [
                          { label: "First", description: "First direction" },
                          { label: "Second", description: "Second direction" },
                        ],
                      },
                    ],
                  }),
            },
          };
          useStore.setState((store) => {
            const environment = store.environmentStateById[LOCAL_ENVIRONMENT_ID]!;
            return {
              environmentStateById: {
                ...store.environmentStateById,
                [LOCAL_ENVIRONMENT_ID]: {
                  ...environment,
                  activityIdsByThreadId: {
                    ...environment.activityIdsByThreadId,
                    [THREAD_ID]: [activity.id],
                  },
                  activityByThreadId: {
                    ...environment.activityByThreadId,
                    [THREAD_ID]: { [activity.id]: activity },
                  },
                },
              },
            };
          });
        } else if (state === "account") {
          useComposerDraftStore
            .getState()
            .setModelSelection(
              THREAD_REF,
              createModelSelection(ProviderInstanceId.make("codex"), "gpt-5"),
            );
        } else if (state === "error") {
          useStore.getState().setError(THREAD_REF, "A newer command failed.");
        } else {
          useStore.setState((store) => {
            const environment = store.environmentStateById[LOCAL_ENVIRONMENT_ID]!;
            return {
              environmentStateById: {
                ...store.environmentStateById,
                [LOCAL_ENVIRONMENT_ID]: {
                  ...environment,
                  threadSessionById: {
                    ...environment.threadSessionById,
                    [THREAD_ID]: {
                      ...environment.threadSessionById[THREAD_ID]!,
                      status: "running",
                      orchestrationStatus: "running",
                      activeTurnId: "new-response" as TurnId,
                    },
                  },
                },
              },
            };
          });
        }
        // Invoke before React commits the replacement, exercising the live
        // store recheck rather than only the next render's disabled button.
        staleButton.click();
        await waitForLayout();
        expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt ?? "").toBe(
          state === "draft" ? "My unsent draft" : "",
        );
        expect(
          wsRequests.filter((request) => request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand),
        ).toHaveLength(0);
        if (["draft", "file", "image", "queue edit", "approval", "question"].includes(state))
          await expect.element(prepare).toBeDisabled();
        else await expect.element(prepare).not.toBeInTheDocument();
        const currentDraft = useComposerDraftStore.getState().getComposerDraft(THREAD_REF);
        if (state === "file") expect(currentDraft?.files[0]?.id).toBe("unsent-file");
        if (state === "image") expect(currentDraft?.images[0]?.id).toBe("unsent-image");
        if (state === "queue edit") expect(currentDraft?.queueEditingItemId).toBe("queued-edit");
        if (state === "error")
          await expect.element(page.getByText("A newer command failed.")).toBeVisible();
      } finally {
        await mounted.cleanup();
      }
    },
  );

  it("does not prepare Claude continuation after navigating away and back to the failed chat", async () => {
    const base = createResponseLimitSnapshot();
    const secondId = ThreadId.make("response-limit-second-chat");
    const source = base.threads[0]!;
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...base,
        threads: [
          ...base.threads,
          {
            ...source,
            id: secondId,
            title: "Another chat",
            messages: [],
            latestTurn: null,
            session: { ...source.session!, threadId: secondId, status: "ready", lastError: null },
          },
        ],
      },
      configureFixture: configureResponseLimitFixture,
    });
    try {
      await waitForComposerEditor();
      const prepare = page.getByRole("button", { name: "Prepare shorter response" });
      await expect.element(prepare).toBeEnabled();
      const previousButton = prepare.element() as HTMLButtonElement;
      await mounted.router.navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: LOCAL_ENVIRONMENT_ID, threadId: secondId },
      });
      await waitForURL(
        mounted.router,
        (path) => path === serverThreadPath(secondId),
        "Navigate to second chat.",
      );
      previousButton.click();
      expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt ?? "").toBe("");
      expect(
        useComposerDraftStore
          .getState()
          .getComposerDraft(scopeThreadRef(LOCAL_ENVIRONMENT_ID, secondId))?.prompt ?? "",
      ).toBe("");
      await mounted.router.navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: LOCAL_ENVIRONMENT_ID, threadId: THREAD_ID },
      });
      await waitForURL(
        mounted.router,
        (path) => path === serverThreadPath(THREAD_ID),
        "Return to failed chat.",
      );
      await expect.element(prepare).toBeEnabled();
      expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt ?? "").toBe("");
      expect(
        wsRequests.filter((request) => request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand),
      ).toHaveLength(0);
    } finally {
      await mounted.cleanup();
    }
  });

  it("shows manual compaction in the used-tools list without a user turn or composer notice", async ({
    signal,
    onTestFinished,
    onTestFailed,
  }) => {
    type Step =
      | "mount"
      | "layout"
      | "send-button"
      | "request"
      | "draft-cleared"
      | "work-log-requested"
      | "work-log-running"
      | "work-log-completed";
    type Phase =
      | `${Step}:${"entered" | "settled"}`
      | `mount:${"viewport" | "styles" | "render" | "websocket" | "bootstrap" | "layout"}`
      | "send-clicked"
      | "cleanup:entered"
      | "cleanup:settled";
    const startedAt = performance.now();
    const phases: { phase: Phase; elapsedMs: number }[] = [];
    let recording = true;
    let retired = false;
    let bodyFailed = false;
    let mounting: ReturnType<typeof mountChatView> | undefined;
    let mountCleanup: (() => Promise<void>) | undefined;
    let cleanupPromise: Promise<void> | undefined;
    const pendingOperations = new Set<Promise<unknown>>();
    const recordPhase = (phase: Phase) => {
      if (!recording) return;
      try {
        if (phases.length === 16) phases.shift();
        const elapsed = performance.now() - startedAt;
        phases.push({
          phase,
          elapsedMs: Number.isFinite(elapsed)
            ? Math.min(60_000, Math.max(0, Math.round(elapsed)))
            : 0,
        });
      } catch {
        /* Passive diagnostics cannot replace an original result. */
      }
    };
    const assertActive = () => {
      if (retired || signal.aborted)
        throw new Error("The exact manual-compaction fixture was retired.");
    };
    const cleanup = (): Promise<void> => {
      retired = true;
      signal.removeEventListener("abort", onAbort);
      // Publish one completion before invoking asynchronous disposal. Cleanup
      // itself and the test body never enter the set they must drain.
      return (cleanupPromise ??= Promise.resolve().then(async () => {
        recordPhase("cleanup:entered");
        try {
          try {
            await mounting;
          } catch {
            // Join the original mount without replacing its body rejection.
          }
          // Keep the exact controls alive until their admitted work settles;
          // a later fixture must not satisfy an old continuation or locator.
          await Promise.allSettled([...pendingOperations]);
        } finally {
          try {
            await mountCleanup?.();
          } finally {
            recordPhase("cleanup:settled");
            recording = false;
          }
        }
      }));
    };
    const onAbort = () => {
      void cleanup().catch(() => undefined);
    };
    const observe = async <T,>(step: Step, operation: () => PromiseLike<T>): Promise<T> => {
      assertActive();
      recordPhase(`${step}:entered`);
      const original = Promise.resolve(operation());
      pendingOperations.add(original);
      try {
        const result = await original;
        assertActive();
        recordPhase(`${step}:settled`);
        return result;
      } finally {
        pendingOperations.delete(original);
      }
    };
    // Public retirement is installed before mount can yield. The shared hook
    // joins this same callback before resetting the RPC harness or DOM.
    onTestFinished(cleanup);
    onTestFailed(() => {
      try {
        console.error("Synthetic manual-compaction phases", { phases });
      } catch {
        /* Preserve the original failure without payload or error text. */
      }
    });
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    const base = createSnapshotForTargetUser({
      targetMessageId: "compact-history" as MessageId,
      targetText: "Existing conversation",
    });
    const snapshot = {
      ...base,
      threads: base.threads.map((thread) =>
        Object.assign({}, thread, {
          latestTurn: {
            turnId: "previous-turn" as TurnId,
            state: "completed" as const,
            requestedAt: isoAt(100),
            startedAt: isoAt(101),
            completedAt: isoAt(130),
            assistantMessageId: null,
          },
          session: thread.session
            ? { ...thread.session, providerInstanceId: ProviderInstanceId.make("codex") }
            : null,
        }),
      ),
    };
    try {
      await observe(
        "mount",
        () =>
          (mounting = mountChatView({
            viewport: DEFAULT_VIEWPORT,
            snapshot,
            lifecycle: {
              assertActive,
              retire: cleanup,
              ownCleanup: (ownedCleanup) => {
                mountCleanup = ownedCleanup;
              },
              observePhase: (phase) => {
                assertActive();
                recordPhase(`mount:${phase}`);
              },
            },
            resolveRpc: (body) =>
              body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand ? { sequence: 2 } : undefined,
          })),
      );
      useComposerDraftStore.getState().setPrompt(THREAD_REF, "/compact");
      await observe("layout", () => waitForLayout());
      const sendButton = await observe("send-button", () => waitForSendButton());
      assertActive();
      // Preserve the original synchronous HTML activation, not another native
      // input or a new readiness condition.
      sendButton.click();
      recordPhase("send-clicked");
      await observe("request", () =>
        vi.waitFor(() =>
          expect(
            wsRequests.some(
              (request) =>
                request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                request.type === "thread.compact",
            ),
          ).toBe(true),
        ),
      );
      const request = wsRequests.find(
        (request) =>
          request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
          request.type === "thread.compact",
      );
      expect(request).toMatchObject({ threadId: THREAD_ID, providerInstanceId: "codex" });
      expect(document.querySelector("[data-compaction-status]")).toBeNull();
      const requested = {
        id: EventId.make("compact-requested"),
        kind: "provider.compaction.requested",
        tone: "info" as const,
        summary: "Compaction requested",
        createdAt: isoAt(180),
        turnId: null,
        payload: { operationId: request?.commandId },
      };
      const started = {
        id: EventId.make("compact-started"),
        kind: "tool.started",
        tone: "tool" as const,
        summary: "Context compaction started",
        createdAt: isoAt(181),
        turnId: "compact-turn" as TurnId,
        payload: {
          itemType: "context_compaction",
          itemId: "compact-item",
          title: "Context compaction",
          status: "inProgress",
        },
      };
      const completed = {
        ...started,
        id: EventId.make("compact-completed"),
        kind: "tool.completed",
        summary: "Context compacted",
        createdAt: isoAt(182),
        payload: { ...started.payload, status: "completed" },
      };
      for (const [sequence, activities, state, label] of [
        [3, [requested], "requested", "Compaction requested"],
        [4, [requested, started], "running", "Compacting context"],
        [5, [requested, started, completed], "completed", "Context compacted"],
      ] as const) {
        assertActive();
        const thread = {
          ...snapshot.threads[0]!,
          activities,
          latestTurn:
            state === "requested"
              ? snapshot.threads[0]!.latestTurn
              : {
                  turnId: started.turnId,
                  state,
                  requestedAt: requested.createdAt,
                  startedAt: started.createdAt,
                  completedAt: state === "completed" ? completed.createdAt : null,
                  assistantMessageId: null,
                },
        };
        chatViewFixture.fixture.snapshot = {
          ...snapshot,
          snapshotSequence: sequence,
          threads: [thread],
        };
        rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
          kind: "snapshot",
          snapshot: { snapshotSequence: sequence, thread },
        });
        await observe(`work-log-${state}`, () =>
          vi.waitFor(() =>
            expect(
              [...document.querySelectorAll("[data-work-log]")]
                .map((node) => node.textContent)
                .join(" "),
            ).toContain(label),
          ),
        );
      }
      expect(document.querySelector("[data-compaction-status]")).toBeNull();
      expect(document.body.textContent).not.toContain("Compacting context");
      expect(wsRequests.some((request) => request.type === "thread.turn.start")).toBe(false);
      await observe("draft-cleared", () =>
        vi.waitFor(() =>
          expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt ?? "").toBe(
            "",
          ),
        ),
      );
    } catch (error) {
      bodyFailed = true;
      throw error;
    } finally {
      if (bodyFailed) {
        try {
          await cleanup();
        } catch {
          // Preserve the primary body failure. Shared retirement still joins
          // and reports the same rejected cleanup under the existing policy.
        }
      } else {
        await cleanup();
      }
    }
  });

  it.for([
    ["completed", "Context compacted"],
    ["failed", "Context compaction failed"],
    ["declined", "Context compaction interrupted"],
  ] as const)(
    "restores %s manual compaction in the used-tools list without an assistant message",
    async ([status, title], testContext) => {
      const owner = createChatViewCallerOwner(testContext, mountChatView, {
        label: "restored-compaction",
      });
      await owner.run(async () => {
        const base = createSnapshotForTargetUser({
          targetMessageId: "compact-restored" as MessageId,
          targetText: "Existing conversation",
        });
        const snapshot = {
          ...base,
          threads: base.threads.map((thread) =>
            Object.assign({}, thread, {
              latestTurn: {
                turnId: "compact-turn" as TurnId,
                state:
                  status === "failed"
                    ? ("error" as const)
                    : status === "declined"
                      ? ("interrupted" as const)
                      : ("completed" as const),
                requestedAt: isoAt(178),
                startedAt: isoAt(179),
                completedAt: isoAt(180),
                assistantMessageId: null,
              },
              activities: [
                {
                  id: EventId.make("restored-compaction"),
                  kind: "tool.completed",
                  tone: "tool" as const,
                  summary: title,
                  createdAt: isoAt(180),
                  turnId: "compact-turn" as TurnId,
                  payload: {
                    itemType: "context_compaction",
                    itemId: "item",
                    title: "Context compaction",
                    status,
                  },
                },
              ],
            }),
          ),
        };
        await owner.mount({ viewport: DEFAULT_VIEWPORT, snapshot });
        await owner.own("work-log", () =>
          vi.waitFor(() =>
            expect(
              [...document.querySelectorAll("[data-work-log]")]
                .map((node) => node.textContent)
                .join(" "),
            ).toContain(title),
          ),
        );
        expect(document.querySelector("[data-compaction-status]")).toBeNull();
        expect(wsRequests.some((request) => request.type === "thread.compact")).toBe(false);
      });
    },
  );

  it("preserves invalid compaction arguments instead of sending them to the model", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "compact-args" as MessageId,
        targetText: "Existing conversation",
        history: "essential",
      }),
    });
    try {
      useComposerDraftStore.getState().setPrompt(THREAD_REF, "/compact focus on tests");
      await waitForLayout();
      (await waitForSendButton()).click();
      await vi.waitFor(() =>
        expect(document.body.textContent).toContain("Use /compact on its own"),
      );
      expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt).toBe(
        "/compact focus on tests",
      );
      expect(
        wsRequests.some(
          (request) => request.type === "thread.turn.start" || request.type === "thread.compact",
        ),
      ).toBe(false);
    } finally {
      await mounted.cleanup();
    }
  });

  it("blocks Cafe Secrets in place when the server cannot confirm support", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "secret-unsupported" as MessageId,
        targetText: "Existing conversation",
        history: "essential",
      }),
      configureFixture: (fixture) => {
        const codex = fixture.serverConfig.providers[0]!;
        fixture.serverConfig = {
          ...fixture.serverConfig,
          providers: [
            ...fixture.serverConfig.providers,
            { ...codex, instanceId: ProviderInstanceId.make("codex-secret-supported") },
          ],
        };
      },
    });
    const api = readEnvironmentApi(LOCAL_ENVIRONMENT_ID)!;
    // An older backend rejects the capability read; the renderer fails closed.
    resetCafeSecretsCapabilityCacheForTests();
    const capabilities = vi
      .spyOn(api.threadSecrets!, "capabilities")
      .mockRejectedValue(new Error("unknown method"));
    const prepare = vi.spyOn(api.threadSecrets!, "prepare");
    try {
      const prompt = "deploy with [sec:hunter2-unsupported] please";
      useComposerDraftStore.getState().setPrompt(THREAD_REF, prompt);
      await waitForLayout();
      (await waitForSendButton()).click();
      await vi.waitFor(() =>
        expect(
          document.querySelector('[data-testid="composer-cafe-secret-error"]')?.textContent,
        ).toContain("Cafe Secrets are not supported by the current provider"),
      );
      expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt).toBe(prompt);
      expect(prepare).not.toHaveBeenCalled();
      expect(wsRequests.some((request) => request.type === "thread.turn.start")).toBe(false);
      expect(JSON.stringify(wsRequests)).not.toContain("hunter2-unsupported");
      // A copied reference needs the same admission and is blocked identically.
      useComposerDraftStore
        .getState()
        .setPrompt(THREAD_REF, "reuse [CAFE_SECRET_0123456789abcdef0123456789abcdef]");
      await waitForLayout();
      (await waitForSendButton()).click();
      await vi.waitFor(() =>
        expect(
          document.querySelector('[data-testid="composer-cafe-secret-error"]')?.textContent,
        ).toContain("Cafe Secrets are not supported by the current provider"),
      );
      expect(prepare).not.toHaveBeenCalled();
      expect(wsRequests.some((request) => request.type === "thread.turn.start")).toBe(false);
      expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt).toBe(
        "reuse [CAFE_SECRET_0123456789abcdef0123456789abcdef]",
      );
      // A refusal belongs to its exact provider/connection. Switching to a
      // supported instance retires it without rewriting the user's input.
      capabilities.mockResolvedValue({ supported: true });
      useComposerDraftStore
        .getState()
        .setModelSelection(
          THREAD_REF,
          createModelSelection(ProviderInstanceId.make("codex-secret-supported"), "gpt-5.3-codex"),
        );
      await vi.waitFor(() =>
        expect(document.querySelector('[data-testid="composer-cafe-secret-error"]')).toBeNull(),
      );
      expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt).toBe(
        "reuse [CAFE_SECRET_0123456789abcdef0123456789abcdef]",
      );
      // Editing the offending text retires the error; escaping makes it literal.
      useComposerDraftStore
        .getState()
        .setPrompt(THREAD_REF, "deploy with \\[sec:hunter2-unsupported] please");
      await vi.waitFor(() =>
        expect(document.querySelector('[data-testid="composer-cafe-secret-error"]')).toBeNull(),
      );
    } finally {
      capabilities.mockRestore();
      prepare.mockRestore();
      await mounted.cleanup();
    }
  });

  it("sends only prepared Cafe Secret references, never the raw value", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "secret-supported" as MessageId,
        targetText: "Existing conversation",
        history: "essential",
      }),
      resolveRpc: (body) =>
        body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand ? { sequence: 41 } : undefined,
    });
    const api = readEnvironmentApi(LOCAL_ENVIRONMENT_ID)!;
    const reference = "[CAFE_SECRET_0123456789abcdef0123456789abcdef]";
    resetCafeSecretsCapabilityCacheForTests();
    const capabilities = vi
      .spyOn(api.threadSecrets!, "capabilities")
      .mockResolvedValue({ supported: true });
    const prepare = vi.spyOn(api.threadSecrets!, "prepare").mockImplementation(async (input) => ({
      text: input.text.replace("[sec:hunter2-supported]", reference),
    }));
    const reveal = vi
      .spyOn(api.threadSecrets!, "reveal")
      .mockResolvedValue({ value: "hunter2-supported" });
    const list = vi.spyOn(api.threadSecrets!, "list").mockResolvedValue({
      secrets: [
        {
          id: "0123456789abcdef0123456789abcdef",
          reference,
          label: "",
          createdAt: "2026-11-11T00:00:00.000Z",
          updatedAt: "2026-11-11T00:00:00.000Z",
        },
      ],
    });
    try {
      useComposerDraftStore
        .getState()
        .setPrompt(THREAD_REF, "use [sec:hunter2-supported] and \\[sec:literal]");
      await waitForLayout();
      (await waitForSendButton()).click();
      await vi.waitFor(() =>
        expect(wsRequests.some((request) => request.type === "thread.turn.start")).toBe(true),
      );
      expect(prepare).toHaveBeenCalledWith(
        expect.objectContaining({ threadId: THREAD_REF.threadId }),
      );
      const start = wsRequests.find(
        (request) => request.type === "thread.turn.start",
      ) as unknown as {
        message: { text: string };
      };
      expect(start.message.text).toContain(reference);
      // Escapes are retained verbatim for the server's single admission.
      expect(start.message.text).toContain("\\[sec:literal]");
      expect(JSON.stringify(wsRequests)).not.toContain("hunter2-supported");
      await vi.waitFor(() =>
        expect(
          [...document.querySelectorAll('[data-message-role="user"] [data-user-message-body]')].map(
            (body) => body.textContent,
          ),
        ).toContain("use [sec:hunter2-supported] and \\[sec:literal]"),
      );
    } finally {
      capabilities.mockRestore();
      prepare.mockRestore();
      reveal.mockRestore();
      list.mockRestore();
      await mounted.cleanup();
    }
  });

  it.for(["provider", "model", "options", "images", "files"] as const)(
    "abandons held Cafe Secret preparation after changing %s and preserves the current draft",
    async (change, context) => {
      const reference = "[CAFE_SECRET_0123456789abcdef0123456789abcdef]";
      const prompt = "Use [sec:synthetic-held-secret] for this task";
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let retired = false;
      let sendCompletion: Promise<void> | undefined;
      let restoreMocks: (() => void) | undefined;
      const capture = (completion: void | Promise<void>) => {
        const original = Promise.resolve(completion);
        sendCompletion = original;
        if (!retired) void owner.own("ack", () => original).catch(() => undefined);
      };
      const owner = createChatViewCallerOwner(context, mountChatView, {
        label: "cafe-secret-preparation",
        beforeDrain: () => {
          retired = true;
          release();
        },
        afterUnmount: async () => {
          // Join the original handler before the shared fixture resets APIs,
          // including an admission that raced exact-test retirement.
          try {
            await sendCompletion;
          } finally {
            if (cafeSecretSendObservation.capture === capture)
              cafeSecretSendObservation.capture = undefined;
            try {
              restoreMocks?.();
            } finally {
              resetCafeSecretsCapabilityCacheForTests();
            }
          }
        },
      });
      await owner.run(async () => {
        const base = createSnapshotForTargetUser({
          targetMessageId: MessageId.make("secret-held-preparation"),
          targetText: "Existing conversation",
          history: "essential",
        });
        const selection = base.threads[0]!.modelSelection;
        const nextModel = "gpt-secret-race-model";
        const unsupportedInstance = ProviderInstanceId.make("opencode");
        cafeSecretSendObservation.capture = capture;
        await owner.mount({
          viewport: DEFAULT_VIEWPORT,
          snapshot: base,
          configureFixture: (fixture) => {
            const codex = fixture.serverConfig.providers.find(
              (provider) => provider.driver === "codex",
            )!;
            fixture.serverConfig = {
              ...fixture.serverConfig,
              providers: [
                ...fixture.serverConfig.providers.map((provider) =>
                  provider === codex
                    ? {
                        ...provider,
                        models: [
                          {
                            slug: selection.model,
                            name: "Current model",
                            isCustom: false,
                            capabilities: createModelCapabilities({ optionDescriptors: [] }),
                          },
                          {
                            slug: nextModel,
                            name: "Other model",
                            isCustom: false,
                            capabilities: createModelCapabilities({ optionDescriptors: [] }),
                          },
                        ],
                      }
                    : provider,
                ),
                {
                  ...codex,
                  driver: ProviderDriverKind.make("opencode"),
                  instanceId: unsupportedInstance,
                },
              ],
            };
          },
          resolveRpc: (body) =>
            body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand ? { sequence: 41 } : undefined,
        });
        const api = readEnvironmentApi(LOCAL_ENVIRONMENT_ID)!;
        resetCafeSecretsCapabilityCacheForTests();
        const capabilities = vi
          .spyOn(api.threadSecrets!, "capabilities")
          .mockResolvedValue({ supported: true });
        const prepare = vi.spyOn(api.threadSecrets!, "prepare").mockImplementation(async () => {
          await gate;
          return { text: prompt.replace("[sec:synthetic-held-secret]", reference) };
        });
        restoreMocks = () => {
          prepare.mockRestore();
          capabilities.mockRestore();
        };
        const store = useComposerDraftStore.getState();
        store.setPrompt(THREAD_REF, prompt);
        const imageData =
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6dAAAAABJRU5ErkJggg==";
        const image = {
          type: "image" as const,
          id: "secret-held-image",
          name: "before.png",
          mimeType: "image/png",
          sizeBytes: 67,
          previewUrl: `data:image/png;base64,${imageData}`,
          file: new File(
            [Uint8Array.from(atob(imageData), (byte) => byte.charCodeAt(0))],
            "before.png",
            { type: "image/png" },
          ),
        };
        const file = {
          id: "secret-held-file",
          environmentId: LOCAL_ENVIRONMENT_ID,
          targetThreadId: THREAD_ID,
          name: "before.txt",
          mimeType: "text/plain",
          sizeBytes: 12,
          status: "ready" as const,
          attachment: {
            type: "file" as const,
            id: "secret-held-file",
            name: "before.txt",
            mimeType: "text/plain",
            sizeBytes: 12,
          },
        };
        store.addImages(THREAD_REF, [image]);
        store.setFiles(THREAD_REF, [file]);
        await owner.own("layout", waitForLayout);
        await owner.own("send", () =>
          page.getByRole("button", { name: "Send message", exact: true }).click(),
        );
        await owner.own("request", () =>
          vi.waitFor(() => expect(prepare).toHaveBeenCalledTimes(1)),
        );
        expect(prepare).toHaveBeenCalledWith({
          threadId: THREAD_ID,
          providerInstanceId: selection.instanceId,
          text: prompt,
        });
        expect(wsRequests.filter((request) => request.type === "thread.turn.start")).toHaveLength(
          0,
        );
        switch (change) {
          case "provider":
            store.setModelSelection(
              THREAD_REF,
              createModelSelection(unsupportedInstance, selection.model),
            );
            break;
          case "model":
            store.setModelSelection(
              THREAD_REF,
              createModelSelection(selection.instanceId, nextModel),
            );
            break;
          case "options":
            store.setModelSelection(
              THREAD_REF,
              createModelSelection(selection.instanceId, selection.model, [
                { id: "reasoningEffort", value: "low" },
              ]),
            );
            break;
          case "images":
            store.removeImage(THREAD_REF, image.id);
            store.addImages(THREAD_REF, [
              { ...image, id: "secret-held-new-image", name: "after.png" },
            ]);
            break;
          case "files":
            store.setFiles(THREAD_REF, [
              {
                ...file,
                id: "secret-held-new-file",
                name: "after.txt",
                attachment: { ...file.attachment, id: "secret-held-new-file", name: "after.txt" },
              },
            ]);
            break;
        }
        const latest = store.getComposerDraft(THREAD_REF)!;
        await owner.own("layout", waitForLayout);
        expect(sendCompletion).toBeDefined();
        release();
        await owner.own("receipt", () => sendCompletion!);
        const preserved = useComposerDraftStore.getState().getComposerDraft(THREAD_REF)!;
        expect(preserved.prompt).toBe(prompt);
        expect(preserved.images).toBe(latest.images);
        expect(preserved.files).toBe(latest.files);
        expect(preserved.activeProvider).toBe(latest.activeProvider);
        expect(preserved.modelSelectionByProvider).toBe(latest.modelSelectionByProvider);
        expect((await owner.own("editor", waitForComposerEditor)).textContent).toBe(prompt);
        expect(document.body.textContent).not.toContain(reference);
        expect(
          wsRequests.filter((request) => request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand),
        ).toHaveLength(0);
        expect(prepare).toHaveBeenCalledTimes(1);
      });
    },
  );

  it("places configured dictation immediately before the send action", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-dictation-action" as MessageId,
        targetText: "dictation action target",
      }),
      resolveRpc: (body) =>
        body._tag === WS_METHODS.dictationGetStatus
          ? { configured: true, canManage: true }
          : undefined,
    });

    try {
      const dictationButton = await waitForElement(
        () => document.querySelector<HTMLButtonElement>('button[aria-label="Start dictation"]'),
        "Unable to find configured dictation button.",
      );
      const sendButton = await waitForSendButton();
      const actionButtons = Array.from(
        dictationButton
          .closest<HTMLElement>('[data-chat-composer-actions="right"]')
          ?.querySelectorAll<HTMLButtonElement>("button") ?? [],
      );
      expect(actionButtons.indexOf(dictationButton)).toBe(actionButtons.indexOf(sendButton) - 1);
    } finally {
      await mounted.cleanup();
    }
  });

  it("shows the current runtime step and exposes every full task on hover without a side panel", async () => {
    // Even an old explicit "open" preference must not turn a runtime checklist
    // into authored plan content. This catches the former Tasks-sidebar path,
    // not just the default-closed presentation.
    useUiStateStore.setState({
      threadPlanSidebarOpenById: {
        [THREAD_KEY]: true,
      },
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotWithRuntimeTaskProgress({ withAuthoredPlan: true }),
    });

    try {
      const trigger = page.getByRole("button", {
        name: /^Task progress: step 5 of 12\b/i,
      });
      await expect.element(trigger).toHaveTextContent("Step 5 / 12");
      expect(findComposerTaskProgressTrigger()).not.toBeNull();

      expect(document.querySelector('button[aria-label="Close plan sidebar"]')).toBeNull();
      expect(
        document.querySelector(
          'button[title="Show plan sidebar"], button[title="Hide plan sidebar"]',
        ),
      ).toBeNull();
      expect(document.querySelector('[data-slot="sheet-popup"]:not([hidden])')).toBeNull();

      await trigger.hover();
      await vi.waitFor(
        () => {
          expect(findComposerTaskProgressPopup()).not.toBeNull();
          expect(findComposerTaskProgressList()).not.toBeNull();
          expect(findComposerTaskProgressScroller()).not.toBeNull();
        },
        { timeout: 8_000, interval: 16 },
      );

      const popup = findComposerTaskProgressPopup();
      const list = findComposerTaskProgressList();
      const scroller = findComposerTaskProgressScroller();
      expect(popup).not.toBeNull();
      expect(list).not.toBeNull();
      expect(scroller).not.toBeNull();
      if (!popup || !list || !scroller) {
        throw new Error("Task progress popup did not finish mounting.");
      }

      const rows = Array.from(
        list.querySelectorAll<HTMLElement>("[data-composer-task-progress-step]"),
      );
      expect(rows).toHaveLength(RUNTIME_TASK_DESCRIPTIONS.length);
      for (const description of RUNTIME_TASK_DESCRIPTIONS) {
        expect(popup.textContent).toContain(description);
      }
      expect(popup.textContent).not.toContain("and more");

      expect(getComputedStyle(scroller).overflowY).toBe("auto");
      expect(scroller.scrollHeight).toBeGreaterThan(scroller.clientHeight);
      scroller.scrollTop = scroller.scrollHeight;
      await waitForLayout();
      const lastRow = rows.at(-1);
      expect(lastRow).toBeTruthy();
      expect(lastRow!.getBoundingClientRect().bottom).toBeLessThanOrEqual(
        scroller.getBoundingClientRect().bottom + 1,
      );

      // Opening the task popover must not opportunistically open the removed
      // runtime Tasks panel or make its authored-plan close control appear.
      expect(document.querySelector('button[aria-label="Close plan sidebar"]')).toBeNull();
      expect(document.querySelector('[data-slot="sheet-popup"]:not([hidden])')).toBeNull();
    } finally {
      await mounted.cleanup();
    }
  });

  it("opens task progress with an ordinary press and restores trigger focus on Escape", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotWithRuntimeTaskProgress(),
    });

    try {
      const trigger = page.getByRole("button", {
        name: /^Task progress: step 5 of 12\b/i,
      });
      const triggerElement = await waitForElement(
        findComposerTaskProgressTrigger,
        "Unable to find task progress trigger.",
      );
      triggerElement.focus();

      // Base UI maps the same press interaction to mouse click, touch tap, and
      // keyboard activation. Exercising the semantic button keeps this an
      // integration test of that shared path rather than a hover-only check.
      await trigger.click();
      await vi.waitFor(() => {
        expect(findComposerTaskProgressPopup()).not.toBeNull();
        expect(triggerElement.getAttribute("aria-expanded")).toBe("true");
      });

      const scroller = findComposerTaskProgressScroller();
      expect(scroller).not.toBeNull();
      scroller?.focus();
      expect(document.activeElement).toBe(scroller);

      await userEvent.keyboard("{Escape}");
      await vi.waitFor(() => {
        expect(findComposerTaskProgressPopup()).toBeNull();
        expect(triggerElement.getAttribute("aria-expanded")).toBe("false");
        expect(document.activeElement).toBe(triggerElement);
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("binds an opted-in companion to the selected chat's running turn even without a checklist", async (context) => {
    const owner = createChatViewCallerOwner(context, mountChatView, {
      label: "composer-rail-docking",
    });
    await owner.run(async () => {
      const other = ThreadId.make("idle-rail-chat");
      const snapshot = addThreadToSnapshot(
        createSnapshotWithRuntimeTaskProgress({ steps: [] }),
        other,
      );
      useUiStateStore.setState({ sessionRailDocked: true });
      updateDevicePreferences({
        installedRenderPlugins: [
          JSON.stringify({
            format: 1,
            id: "companion",
            name: "Companion",
            slots: {
              darkTheme: {
                colors: {
                  canvas: "#101010",
                  panel: "#101010",
                  card: "#101010",
                  text: "#ffffff",
                  muted: "#aaaaaa",
                  accent: "#bbaaff",
                  highlight: "#ffaabb",
                },
                symbols: [[["#ffffff", "M0 0H1V1H0Z"]]],
                wallpaper: "grid",
                spinner: 0,
                toolCorners: [0, 0, 0, 0],
                composerCorners: [0, 0, 0, 0],
                railCompanion: { body: 0, foreground: 0, dream: 0, badge: 0, running: 0 },
              },
            },
          }),
        ],
        enabledRenderPlugins: ["companion"],
      });
      const mounted = await owner.mount({ viewport: WIDE_FOOTER_VIEWPORT, snapshot });
      const select = (threadId: ThreadId) =>
        owner.own("route", () =>
          mounted.router.navigate({
            to: "/$environmentId/$threadId",
            params: { environmentId: LOCAL_ENVIRONMENT_ID, threadId },
          }),
        );
      const expectPose = (pose: "resting" | "running") =>
        owner.own("rail", () =>
          vi.waitFor(() => {
            expect(
              findSessionRail()?.querySelector("[data-rail-pose]")?.getAttribute("data-rail-pose"),
            ).toBe(pose);
          }),
        );
      await expectPose("running");
      await select(other);
      await expectPose("resting");
      await select(THREAD_ID);
      await expectPose("running");
      owner.assertActive();
      const thread = createSnapshotWithRuntimeTaskProgress({ terminal: true, steps: [] })
        .threads[0]!;
      rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
        kind: "snapshot",
        snapshot: { snapshotSequence: snapshot.snapshotSequence + 1, thread },
      });
      await expectPose("resting");
      owner.assertActive();
      updateDevicePreferences({ enabledRenderPlugins: [] });
      await owner.own("rail", () =>
        vi.waitFor(() => {
          expect(findSessionRail()?.querySelector("[data-rail-companion]")).toBeNull();
        }),
      );
    });
  });

  it("keeps an older-turn active child in the task popover and docked rail until its canonical terminal event", async () => {
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot: createSnapshotWithCrossTurnActiveSubagent(),
    });

    try {
      // The current parent turn intentionally differs from the child's
      // spawning turn. This is the production boundary where reusing the
      // transcript's latest-turn filter would incorrectly hide the child.
      expect(selectThreadByRef(useStore.getState(), THREAD_REF)?.latestTurn?.turnId).toBe(
        "turn-after-cross-turn-subagent-spawn",
      );
      await page.getByRole("button", { name: /^1 active subagent\. Show task list$/i }).click();

      const subagentRow = page
        .getByRole("region", { name: "Active subagents" })
        .getByRole("button", {
          name: /Cross-turn roster audit, Working\. Verify the child survives latest-turn filtering\. Open details/i,
        });
      await expect.element(subagentRow).toBeVisible();

      await page.getByRole("button", { name: "Show on the side" }).click();
      await vi.waitFor(() => {
        expect(findSessionRail()).not.toBeNull();
        expect(findSessionRail()?.textContent).toContain("Cross-turn roster audit");
        expect(findComposerTaskProgressTrigger()).toBeNull();
      });
      await expect.element(subagentRow).toBeVisible();

      // Exercise the canonical stream reducer instead of replacing the
      // detail snapshot. The terminal edge belongs to the older spawning
      // turn and must remove the child while leaving the newer turn current.
      rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
        kind: "event",
        event: {
          type: "thread.activity-appended",
          sequence: chatViewFixture.fixture.snapshot.snapshotSequence + 1,
          eventId: EventId.make("event-cross-turn-active-subagent-completed"),
          aggregateKind: "thread",
          aggregateId: THREAD_ID,
          occurredAt: isoAt(1_020),
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          payload: {
            threadId: THREAD_ID,
            activity: {
              id: EventId.make("activity-cross-turn-active-subagent-completed"),
              tone: "info",
              kind: "task.completed",
              summary: "Subagent completed",
              payload: {
                taskId: "provider-child-cross-turn-roster",
                taskType: "subagent",
                status: "completed",
                detail: "Verified cross-turn roster behavior",
                subagent: {
                  threadId: "provider-child-cross-turn-roster",
                  runtimeId: SUBAGENT_RUNTIME_ID,
                  label: "Cross-turn roster audit",
                  path: "/root/cross_turn_roster_audit",
                  objective: "Verify the child survives latest-turn filtering",
                  status: "completed",
                  startedAt: isoAt(1_001),
                },
              },
              turnId: "turn-cross-turn-subagent-spawn" as TurnId,
              sequence: 2,
              createdAt: isoAt(1_020),
            },
          },
        },
      });

      await vi.waitFor(() => {
        expect(findSessionRail()?.textContent).not.toContain("Cross-turn roster audit");
        expectEmptyScheduledSessionRailTasks();
        expect(selectThreadByRef(useStore.getState(), THREAD_REF)?.latestTurn?.turnId).toBe(
          "turn-after-cross-turn-subagent-spawn",
        );
      });

      await page.getByRole("button", { name: "Show in composer" }).click();
      await vi.waitFor(() => {
        expect(findSessionRail()).toBeNull();
        expect(findComposerTaskProgressTrigger()?.getAttribute("aria-label")).toBe(
          "Tasks and scheduled follow-ups. Show task list",
        );
        expect(findComposerTaskProgressTrigger()?.textContent).not.toContain("agent");
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("removes a child from active tasks when runtime evidence is cleared but keeps its history inspectable", async () => {
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot: createSnapshotWithCrossTurnActiveSubagent(),
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          clientSettings: {
            ...nextFixture.serverConfig.clientSettings,
            ambianceAtriumEnabled: true,
          },
        };
      },
    });

    try {
      await page.getByRole("button", { name: /^1 active subagent\. Show task list$/i }).click();
      await page.getByRole("button", { name: "Show on the side" }).click();
      await vi.waitFor(() => {
        expect(findSessionRail()?.textContent).toContain("Cross-turn roster audit");
      });

      const session = chatViewFixture.fixture.snapshot.threads.find(
        (thread) => thread.id === THREAD_ID,
      )?.session;
      expect(session).toBeDefined();
      // This is an authoritative native-session clear, not a renderer socket
      // reconnect or a child completion. Leave the parent's running status,
      // latest turn, and original active child event unchanged: generation
      // evidence alone must invalidate the roster and its ticking clock.
      rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
        kind: "event",
        event: {
          type: "thread.session-set",
          sequence: chatViewFixture.fixture.snapshot.snapshotSequence + 1,
          eventId: EventId.make("event-cross-turn-subagent-runtime-cleared"),
          aggregateKind: "thread",
          aggregateId: THREAD_ID,
          occurredAt: isoAt(1_020),
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          payload: {
            threadId: THREAD_ID,
            session: {
              ...session,
              subagentRuntimeId: null,
              updatedAt: isoAt(1_020),
            },
          },
        },
      });

      await vi.waitFor(() => {
        const thread = selectThreadByRef(useStore.getState(), THREAD_REF);
        expect(thread?.session?.subagentRuntimeId).toBeNull();
        expect(thread?.session?.orchestrationStatus).toBe("running");
        expect(findSessionRail()?.textContent).not.toContain("Cross-turn roster audit");
        expectEmptyScheduledSessionRailTasks();
        expect(findSessionRail()?.textContent).not.toContain("1 active");
      });
      await page.getByRole("button", { name: "Show in composer" }).click();
      await vi.waitFor(() => {
        expect(findSessionRail()).toBeNull();
        expect(findComposerTaskProgressTrigger()?.getAttribute("aria-label")).toBe(
          "Tasks and scheduled follow-ups. Show task list",
        );
        expect(findComposerTaskProgressTrigger()?.textContent).not.toContain("agent");
      });

      useTaskAtriumStore.getState().setOpen(true);
      const historicalChild = page.getByRole("button", {
        name: "View Cross-turn roster audit activity",
        exact: true,
      });
      await expect.element(historicalChild).not.toBeInTheDocument();
      await page.getByRole("button", { name: "History (1)", exact: true }).click();
      await expect.element(historicalChild).toBeVisible();
      await expect.element(historicalChild).toMatchTextContent("Status unavailable");
      await historicalChild.click();
      const detail = page.getByRole("region", {
        name: "Subagent detail: Cross-turn roster audit",
      });
      await expect.element(detail.getByText("Status unavailable", { exact: true })).toBeVisible();
      expect(document.querySelector('[data-subagent-detail-elapsed="true"]')).toBeNull();
      expect(document.querySelector('[data-subagent-live-elapsed="true"]')).toBeNull();
    } finally {
      useTaskAtriumStore.getState().setOpen(false);
      await mounted.cleanup();
    }
  });

  it("keeps the pressed task popover contained at 430px and omits the compact plan-sidebar action", async () => {
    useUiStateStore.setState({
      threadPlanSidebarOpenById: {
        [THREAD_KEY]: true,
      },
    });
    const mounted = await mountChatView({
      viewport: COMPACT_FOOTER_VIEWPORT,
      snapshot: createSnapshotWithRuntimeTaskProgress(),
    });

    try {
      const trigger = page.getByRole("button", {
        name: /^Task progress: step 5 of 12\b/i,
      });
      await trigger.click();
      await vi.waitFor(() => expect(findComposerTaskProgressPopup()).not.toBeNull());

      const popup = findComposerTaskProgressPopup();
      const scroller = findComposerTaskProgressScroller();
      const outerViewport = popup?.querySelector<HTMLElement>('[data-slot="popover-viewport"]');
      expect(popup).not.toBeNull();
      expect(scroller).not.toBeNull();
      expect(outerViewport).not.toBeNull();
      if (!popup || !scroller) {
        throw new Error("Compact task progress popup did not finish mounting.");
      }

      const popupBounds = popup.getBoundingClientRect();
      expect(popupBounds.left).toBeGreaterThanOrEqual(-1);
      expect(popupBounds.right).toBeLessThanOrEqual(window.innerWidth + 1);
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(
        document.documentElement.clientWidth,
      );
      expect(document.body.scrollWidth).toBeLessThanOrEqual(document.body.clientWidth);
      expect(getComputedStyle(outerViewport!).overflowY).toBe("hidden");
      expect(getComputedStyle(scroller).overflowY).toBe("auto");
      expect(scroller.scrollHeight).toBeGreaterThan(scroller.clientHeight);
      expect(scroller.getBoundingClientRect().bottom).toBeLessThanOrEqual(
        outerViewport!.getBoundingClientRect().bottom + 1,
      );
      expect(outerViewport!.scrollTop).toBe(0);

      await userEvent.keyboard("{Escape}");
      await vi.waitFor(() => expect(findComposerTaskProgressPopup()).toBeNull());

      const moreControls = page.getByRole("button", { name: "More composer controls" });
      await moreControls.click();
      await vi.waitFor(() => {
        expect(document.querySelector('[data-slot="menu-popup"]')).not.toBeNull();
      });
      const compactSidebarAction = Array.from(
        document.querySelectorAll<HTMLElement>('[data-slot="menu-item"]'),
      ).find((item) => /^(?:Show|Hide) plan sidebar$/i.test(item.textContent?.trim() ?? ""));
      expect(compactSidebarAction).toBeUndefined();
      expect(document.querySelector('button[aria-label="Close plan sidebar"]')).toBeNull();
      expect(document.querySelector('[data-slot="sheet-popup"]:not([hidden])')).toBeNull();
    } finally {
      await mounted.cleanup();
    }
  });

  it.each([
    ["the latest provider checklist is explicitly empty", { steps: [] }],
    ["the latest turn is terminal", { terminal: true }],
  ] as const)(
    "retains scheduling without stale task progress when %s",
    async (_reason, options) => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotWithRuntimeTaskProgress(options),
      });

      try {
        await waitForLayout();
        expect(findComposerTaskProgressTrigger()?.getAttribute("aria-label")).toBe(
          "Tasks and scheduled follow-ups. Show task list",
        );
        expect(findComposerTaskProgressPopup()).toBeNull();
        expect(document.querySelector('button[aria-label^="Task progress: step"]')).toBeNull();
      } finally {
        await mounted.cleanup();
      }
    },
  );

  it("docks the runtime checklist and context usage into the session rail on a wide viewport", async (context) => {
    const owner = createChatViewCallerOwner(context, mountChatView, {
      label: "composer-rail-docking",
    });
    await owner.run(async () => {
      await owner.mount({
        viewport: WIDE_FOOTER_VIEWPORT,
        snapshot: createSnapshotWithRuntimeTaskProgress({ withContextWindow: true }),
        configureFixture: (nextFixture) => {
          const [codexProvider] = nextFixture.serverConfig.providers;
          if (!codexProvider) return;
          nextFixture.serverConfig = {
            ...nextFixture.serverConfig,
            providers: [
              {
                ...codexProvider,
                accountRateLimits: {
                  checkedAt: NOW_ISO,
                  rateLimits: {
                    limitId: "codex",
                    primary: {
                      usedPercent: 1,
                      windowDurationMins: 10_080,
                      resetsAt: 1_788_278_880,
                    },
                  },
                },
              },
            ],
          };
        },
      });

      const trigger = page.getByRole("button", {
        name: /^Task progress: step 5 of 12\b/i,
      });
      await owner.own("controls", () => trigger.click());
      await owner.own("preview", () =>
        vi.waitFor(() => expect(findComposerTaskProgressPopup()).not.toBeNull()),
      );
      await owner.own("rail", () => page.getByRole("button", { name: "Show on the side" }).click());

      await owner.own("rail", () =>
        vi.waitFor(() => {
          expect(findSessionRail()).not.toBeNull();
          expect(useDeskStore.getState().desk.groups.g1?.sessionRailDocked).toBe(true);
          expect(useUiStateStore.getState().sessionRailDocked).toBe(false);
        }),
      );

      const rail = findSessionRail();
      expect(rail).not.toBeNull();
      if (!rail) {
        throw new Error("Session rail did not mount after docking.");
      }
      for (const description of RUNTIME_TASK_DESCRIPTIONS) {
        expect(rail.textContent).toContain(description);
      }
      expect(rail.textContent).toContain("213k");
      expect(rail.textContent).toContain("258k");
      expect(rail.textContent).toContain("6.6m");
      expect(rail.textContent).toContain("Primary window");
      expect(findComposerTaskProgressPopup()).toBeNull();
      expect(document.querySelector('button[aria-label^="Context window"]')).toBeNull();
      expect(findComposerTaskProgressTrigger()).toBeNull();

      const column = rail.closest<HTMLElement>('[data-chat-right-column="true"]')!;
      const initialWidth = column.getBoundingClientRect().width;
      const separator = page.getByRole("separator", { name: "Resize Sidebar", exact: true });
      await expect.element(separator).toBeVisible();
      await owner.own("controls", () => separator.click());
      await expect.element(separator).toHaveFocus();
      await owner.own("input", async () => {
        const bounds = separator.element().getBoundingClientRect();
        const start = browserInputPoint({
          x: bounds.left + bounds.width / 2,
          y: bounds.top + bounds.height / 2,
        });
        const end = browserInputPoint({
          x: bounds.left + bounds.width / 2 - 80,
          y: bounds.top + bounds.height / 2,
        });
        const input = cdp();
        let releaseRequired = false;
        await input.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...start });
        try {
          // Own release before native press admission; a rejected response
          // cannot prove Chromium did not receive that exact press.
          releaseRequired = true;
          await input.send("Input.dispatchMouseEvent", {
            type: "mousePressed",
            ...start,
            button: "left",
            buttons: 1,
            clickCount: 1,
          });
          await input.send("Input.dispatchMouseEvent", {
            type: "mouseMoved",
            ...end,
            button: "left",
            buttons: 1,
          });
        } finally {
          if (releaseRequired) {
            await input.send("Input.dispatchMouseEvent", {
              type: "mouseReleased",
              ...end,
              button: "left",
              buttons: 0,
              clickCount: 1,
            });
          }
        }
      });
      await owner.own("rail", () =>
        vi.waitFor(() => {
          expect(column.getBoundingClientRect().width).toBeCloseTo(initialWidth + 80, 0);
          expect(useUiStateStore.getState().chatRightPanelWidth).toBe(
            Math.round(initialWidth + 80),
          );
          expect(findSessionRail()).toBe(rail);
        }),
      );
      await owner.own("input", () => userEvent.keyboard("{ArrowRight}"));
      await owner.own("rail", () =>
        vi.waitFor(() => {
          expect(column.getBoundingClientRect().width).toBeCloseTo(initialWidth + 70, 0);
          expect(useUiStateStore.getState().chatRightPanelWidth).toBe(
            Math.round(initialWidth + 70),
          );
        }),
      );

      await owner.own("controls", () =>
        page.getByRole("button", { name: "Show in composer" }).click(),
      );
      await owner.own("rail", () =>
        vi.waitFor(() => {
          expect(findSessionRail()).toBeNull();
          expect(useDeskStore.getState().desk.groups.g1?.sessionRailDocked).toBe(false);
          expect(useUiStateStore.getState().sessionRailDocked).toBe(false);
        }),
      );
      expect(document.querySelector('button[aria-label^="Context window"]')).not.toBeNull();
      await owner.own("reopen", () =>
        page.getByRole("button", { name: /^Task progress: step 5 of 12\b/i }).click(),
      );
      await owner.own("preview", () =>
        vi.waitFor(() => expect(findComposerTaskProgressPopup()).not.toBeNull()),
      );
    });
  });

  it("updates docked sidebar quota immediately when switching provider or model before sending", async (context) => {
    const owner = createChatViewCallerOwner(context, mountChatView, {
      label: "composer-rail-docking",
    });

    const baseSnapshot = createDraftOnlySnapshot();
    const unsentCodexSnapshot = addThreadToSnapshot(baseSnapshot, THREAD_ID);
    const snapshotWithUnsentCodexThread: OrchestrationReadModel = {
      ...unsentCodexSnapshot,
      threads: unsentCodexSnapshot.threads.map((thread) =>
        thread.id === THREAD_ID
          ? {
              ...thread,
              messages: [],
              session: null,
              modelSelection: {
                instanceId: ProviderInstanceId.make("codex"),
                model: "gpt-5.3-codex",
              },
            }
          : thread,
      ),
    };

    const claudeQuota = WS_METHODS.serverSubscribeProviderQuota;
    const activeClaudeQuota = () => rpcHarness.activeStreamRequests(claudeQuota);
    const allClaudeQuota = () => wsRequests.filter((request) => request._tag === claudeQuota);
    const pickProviderModel = async (
      instanceId: string,
      modelName: string,
      beforePick?: () => Promise<void>,
    ) => {
      const trigger = await waitForElement(
        () => document.querySelector<HTMLElement>('[data-chat-provider-model-picker="true"]'),
        "Unable to find composer model picker.",
      );
      await owner.own("picker", () => page.elementLocator(trigger).click());
      const tab = await waitForElement(
        () => document.querySelector<HTMLElement>(`[data-model-picker-provider="${instanceId}"]`),
        `Unable to find provider tab ${instanceId} in model picker.`,
      );
      await owner.own("picker", () => page.elementLocator(tab).click());
      await beforePick?.();
      const modelItem = await waitForElement(
        () =>
          Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find((option) =>
            option.textContent?.includes(modelName),
          ) ?? null,
        `Unable to find model ${modelName} in model picker.`,
      );
      await owner.own("picker", () => page.elementLocator(modelItem).click());
    };

    useUiStateStore.setState({ sessionRailDocked: true });
    await owner.run(async () => {
      await owner.mount({
        viewport: WIDE_FOOTER_VIEWPORT,
        snapshot: snapshotWithUnsentCodexThread,
        configureFixture: (nextFixture) => {
          const baseCodex = nextFixture.serverConfig.providers[0]!;
          const futureReset = Math.floor(Date.now() / 1_000) + 7_200;
          nextFixture.serverConfig = {
            ...nextFixture.serverConfig,
            providers: [
              {
                ...baseCodex,
                driver: ProviderDriverKind.make("codex"),
                instanceId: ProviderInstanceId.make("codex"),
                displayName: "Codex",
                enabled: true,
                installed: true,
                status: "ready",
                auth: { status: "authenticated" },
                models: [
                  {
                    slug: "gpt-5.3-codex",
                    name: "GPT-5.3 Codex",
                    isCustom: false,
                    capabilities: createModelCapabilities({ optionDescriptors: [] }),
                  },
                ],
                accountRateLimits: {
                  checkedAt: new Date().toISOString(),
                  rateLimits: {
                    limitId: "codex",
                    primary: {
                      usedPercent: 19,
                      windowDurationMins: 10_080,
                      resetsAt: futureReset,
                    },
                    credits: {
                      hasCredits: true,
                      unlimited: false,
                      balance: "42277.62",
                    },
                  },
                  rateLimitResetCredits: {
                    availableCount: 0,
                  },
                },
              },
              {
                driver: ProviderDriverKind.make("claudeAgent"),
                instanceId: ProviderInstanceId.make("claudeAgent"),
                displayName: "Claude",
                enabled: true,
                installed: true,
                version: "2.1.301",
                status: "ready",
                auth: { status: "authenticated" },
                checkedAt: NOW_ISO,
                models: [
                  {
                    slug: "claude-opus-5-5",
                    name: "Claude Opus 5.5",
                    isCustom: false,
                    capabilities: createModelCapabilities({ optionDescriptors: [] }),
                  },
                  {
                    slug: "claude-fable-5-1",
                    name: "Claude Fable 5.1",
                    isCustom: false,
                    capabilities: createModelCapabilities({ optionDescriptors: [] }),
                  },
                ],
                slashCommands: [],
                skills: [],
              },
              {
                driver: ProviderDriverKind.make("gemini"),
                instanceId: ProviderInstanceId.make("gemini"),
                displayName: "Gemini",
                enabled: true,
                installed: true,
                version: "1.5.16",
                status: "ready",
                auth: { status: "authenticated" },
                checkedAt: NOW_ISO,
                models: [
                  {
                    slug: "gemini-4-neon",
                    name: "Gemini 4 Neon",
                    isCustom: false,
                    capabilities: createModelCapabilities({ optionDescriptors: [] }),
                  },
                ],
                slashCommands: [],
                skills: [],
                accountRateLimits: {
                  checkedAt: new Date().toISOString(),
                  rateLimits: {
                    limitId: "gemini-5h",
                    limitName: "Gemini Models",
                    primary: {
                      usedPercent: 12,
                      windowDurationMins: 300,
                      resetsAt: futureReset,
                    },
                  },
                },
              },
            ],
          };
        },
      });

      await owner.own("rail", () =>
        vi.waitFor(() => {
          const railText = findSessionRail()?.textContent ?? "";
          expect(railText).toContain("81% left");
          expect(railText).toContain("42,277.62");
        }),
      );

      // Let the picker preview a real account observation before selection.
      // It must not replace the still-selected Codex rail or outlive the picker.
      await pickProviderModel("claudeAgent", "Claude Opus 5.5", async () => {
        await owner.own("picker", () =>
          vi.waitFor(() => expect(activeClaudeQuota()).toHaveLength(1)),
        );
        rpcHarness.emitStreamValue(claudeQuota, {
          report: {
            source: "claude-cli",
            observedAt: new Date().toISOString(),
            meters: [
              {
                kind: "session",
                group: "session",
                usedPercent: 13,
                resetsAt: null,
                severity: "normal",
                isActive: true,
              },
            ],
          },
        });
        await owner.own("picker", () =>
          vi.waitFor(() => {
            expect(document.querySelector("[data-model-picker-quota]")?.textContent).toContain(
              "87% left",
            );
            expect(findSessionRail()?.textContent).toContain("81% left");
          }),
        );
      });

      await owner.own("rail", () =>
        vi.waitFor(() => {
          const railText = findSessionRail()?.textContent ?? "";
          expect(railText).not.toContain("81% left");
          expect(railText).not.toContain("42,277.62");
          expect(document.querySelector("[data-model-picker-quota]")).toBeNull();
          expect(allClaudeQuota()).toHaveLength(2);
          expect(activeClaudeQuota()).toHaveLength(1);
          expect(activeClaudeQuota()[0]).toBe(allClaudeQuota()[1]);
        }),
      );
      const railRequest = activeClaudeQuota()[0];
      expect(wsRequests.some((request) => request.type === "thread.turn.start")).toBe(false);

      rpcHarness.emitStreamValue(WS_METHODS.serverSubscribeProviderQuota, {
        report: {
          source: "claude-cli",
          observedAt: new Date().toISOString(),
          meters: [
            {
              kind: "session",
              group: "session",
              usedPercent: 25,
              resetsAt: null,
              severity: "normal",
              isActive: true,
            },
            {
              kind: "weekly_all",
              group: "weekly",
              usedPercent: 40,
              resetsAt: null,
              severity: "normal",
              isActive: false,
            },
            {
              kind: "weekly_scoped",
              group: "weekly",
              usedPercent: 10,
              modelLabel: "Fable",
              resetsAt: null,
              severity: "normal",
              isActive: false,
            },
          ],
        },
      });

      await owner.own("rail", () =>
        vi.waitFor(() => {
          const railText = findSessionRail()?.textContent ?? "";
          expect(railText).toContain("75% left");
          expect(railText).toContain("60% left");
          expect(railText).not.toContain("Weekly · Fable");
        }),
      );

      await pickProviderModel("claudeAgent", "Claude Fable 5.1");

      await owner.own("rail", () =>
        vi.waitFor(() => {
          const railText = findSessionRail()?.textContent ?? "";
          expect(railText).toContain("Weekly · Fable");
          expect(railText).toContain("90% left");
          expect(railText).not.toContain("60% left");
          // The temporary preview may also have subscribed while open. The
          // same rail handler must survive the model-only switch, with its
          // existing reading and without an additional active subscriber.
          expect(activeClaudeQuota()).toHaveLength(1);
          expect(activeClaudeQuota()[0]).toBe(railRequest);
        }),
      );

      await pickProviderModel("gemini", "Gemini 4 Neon");

      await owner.own("rail", () =>
        vi.waitFor(() => {
          const railText = findSessionRail()?.textContent ?? "";
          expect(railText).toContain("Gemini Models");
          expect(railText).toContain("88% left");
          expect(railText).not.toContain("75% left");
          expect(railText).not.toContain("Weekly · Fable");
          expect(activeClaudeQuota()).toHaveLength(0);
          expect(
            rpcHarness.activeStreamRequests(WS_METHODS.serverSubscribeGeminiQuotaRefresh),
          ).toEqual([{ _tag: WS_METHODS.serverSubscribeGeminiQuotaRefresh, instanceId: "gemini" }]);
        }),
      );

      await pickProviderModel("codex", "GPT-5.3 Codex");

      await owner.own("rail", () =>
        vi.waitFor(() => {
          const railText = findSessionRail()?.textContent ?? "";
          expect(railText).toContain("81% left");
          expect(railText).toContain("42,277.62");
          expect(railText).not.toContain("Gemini Models");
          expect(activeClaudeQuota()).toHaveLength(0);
          expect(
            rpcHarness.activeStreamRequests(WS_METHODS.serverSubscribeGeminiQuotaRefresh),
          ).toHaveLength(0);
        }),
      );
      for (const request of allClaudeQuota()) {
        expect(request).toEqual({ _tag: claudeQuota, instanceId: "claudeAgent" });
        expect(request).not.toHaveProperty("session");
      }
      expect(wsRequests.some((request) => request.type === "thread.turn.start")).toBe(false);
    });
  });

  it("shows selected Claude account usage in the docked sidebar for a fresh unsent draft even when draft fallback defaults to Codex", async (context) => {
    const owner = createChatViewCallerOwner(context, mountChatView, {
      label: "composer-rail-docking",
    });
    const claudeInstanceId = ProviderInstanceId.make("claudeAgent");

    setDraftThreadWithoutWorktree();
    useComposerDraftStore.setState({
      stickyModelSelectionByProvider: {
        [claudeInstanceId]: createModelSelection(claudeInstanceId, "claude-opus-5-5"),
      },
      stickyActiveProvider: claudeInstanceId,
    });
    useComposerDraftStore
      .getState()
      .setModelSelection(THREAD_REF, createModelSelection(claudeInstanceId, "claude-opus-5-5"));
    useUiStateStore.setState({ sessionRailDocked: true });

    await owner.run(async () => {
      await owner.mount({
        viewport: WIDE_FOOTER_VIEWPORT,
        snapshot: createDraftOnlySnapshot(),
        configureFixture: (nextFixture) => {
          const baseCodex = nextFixture.serverConfig.providers[0]!;
          nextFixture.serverConfig = {
            ...nextFixture.serverConfig,
            providers: [
              {
                ...baseCodex,
                accountRateLimits: {
                  checkedAt: new Date().toISOString(),
                  rateLimits: {
                    limitId: "codex",
                    primary: {
                      usedPercent: 19,
                      windowDurationMins: 10_080,
                      resetsAt: Math.floor(Date.now() / 1_000) + 7_200,
                    },
                    credits: {
                      hasCredits: true,
                      unlimited: false,
                      balance: "42277.62",
                    },
                  },
                },
              },
              {
                driver: ProviderDriverKind.make("claudeAgent"),
                instanceId: claudeInstanceId,
                displayName: "Claude",
                enabled: true,
                installed: true,
                version: "2.1.301",
                status: "ready",
                auth: { status: "authenticated" },
                checkedAt: NOW_ISO,
                models: [
                  {
                    slug: "claude-opus-5-5",
                    name: "Claude Opus 5.5",
                    isCustom: false,
                    capabilities: createModelCapabilities({ optionDescriptors: [] }),
                  },
                ],
                slashCommands: [],
                skills: [],
              },
            ],
          };
        },
      });

      await owner.own("rail", () =>
        vi.waitFor(() => {
          const railText = findSessionRail()?.textContent ?? "";
          expect(findSessionRail()).not.toBeNull();
          expect(railText).not.toContain("81% left");
          expect(railText).not.toContain("42,277.62");
          expect(
            wsRequests.filter(
              (request) => request._tag === WS_METHODS.serverSubscribeProviderQuota,
            ),
          ).toHaveLength(1);
        }),
      );
      expect(
        wsRequests.find((request) => request._tag === WS_METHODS.serverSubscribeProviderQuota),
      ).toMatchObject({ instanceId: "claudeAgent" });
      expect(
        wsRequests.find((request) => request._tag === WS_METHODS.serverSubscribeProviderQuota),
      ).not.toHaveProperty("session");

      rpcHarness.emitStreamValue(WS_METHODS.serverSubscribeProviderQuota, {
        report: {
          source: "claude-cli",
          observedAt: new Date().toISOString(),
          meters: [
            {
              kind: "session",
              group: "session",
              usedPercent: 14,
              resetsAt: null,
              severity: "normal",
              isActive: true,
            },
          ],
        },
      });

      await owner.own("rail", () =>
        vi.waitFor(() => {
          const railText = findSessionRail()?.textContent ?? "";
          expect(railText).toContain("86% left");
          expect(railText).not.toContain("81% left");
        }),
      );
    });
  });

  it("keeps the Tasks column aligned and full height while an Axiom provider warning is visible", async () => {
    const instanceId = ProviderInstanceId.make("axiom");
    const base = createSnapshotForTargetUser({
      targetMessageId: "warning-user" as MessageId,
      targetText: "Axiom warning layout",
    });
    const snapshot = {
      ...base,
      threads: base.threads.map((thread) => ({
        ...thread,
        modelSelection: { instanceId, model: "native-model" },
        session: thread.session
          ? {
              ...thread.session,
              provider: ProviderDriverKind.make("axiom"),
              providerInstanceId: instanceId,
            }
          : null,
      })),
    };
    useUiStateStore.setState({ sessionRailDocked: true });
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot,
      configureFixture: (next) => {
        next.serverConfig = {
          ...next.serverConfig,
          providers: [
            {
              ...next.serverConfig.providers[0]!,
              instanceId,
              driver: ProviderDriverKind.make("axiom"),
              displayName: "Axiom",
              status: "warning",
              auth: { status: "unknown" },
              message:
                "Axiom's account check is temporarily unavailable. Refresh this provider to try again.",
              models: [
                {
                  slug: "native-model",
                  name: "DeepSeek V4.1 Flash",
                  isCustom: false,
                  capabilities: null,
                },
              ],
            },
          ],
        };
      },
    });
    try {
      const banner = await waitForElement(
        () => document.querySelector<HTMLElement>('[data-provider-status-banner="true"]'),
        "Provider warning did not appear",
      );
      const rail = await waitForElement(
        () => document.querySelector<HTMLElement>('[data-chat-right-column="true"]'),
        "Tasks column did not appear",
      );
      const header = document.querySelector<HTMLElement>('[data-chat-view-header="true"]')!;
      const before = rail.getBoundingClientRect();
      expect(banner.getBoundingClientRect().height).toBeGreaterThan(0);
      expect(Math.abs(before.top - header.getBoundingClientRect().bottom)).toBeLessThanOrEqual(1);
      expect(banner.getBoundingClientRect().right).toBeLessThanOrEqual(before.left + 1);
      await page.screenshot({
        path: "../../../../.explorations/axiom-health-layout/provider-warning-rail.png",
      });
      await page.getByRole("button", { name: "Dismiss provider status", exact: true }).click();
      await vi.waitFor(() =>
        expect(document.querySelector('[data-provider-status-banner="true"]')).toBeNull(),
      );
      const after = rail.getBoundingClientRect();
      expect(Math.abs(after.top - before.top)).toBeLessThanOrEqual(1);
      expect(Math.abs(after.height - before.height)).toBeLessThanOrEqual(1);
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps composer popovers when the session rail is preferred on a narrow viewport", async () => {
    useUiStateStore.setState({ sessionRailDocked: true });
    const mounted = await mountChatView({
      viewport: COMPACT_FOOTER_VIEWPORT,
      snapshot: createSnapshotWithRuntimeTaskProgress({ withContextWindow: true }),
    });

    try {
      expect(findSessionRail()).toBeNull();
      expect(document.querySelector('button[aria-label^="Context window"]')).not.toBeNull();
      const trigger = page.getByRole("button", {
        name: /^Task progress: step 5 of 12\b/i,
      });
      await trigger.click();
      await vi.waitFor(() => expect(findComposerTaskProgressPopup()).not.toBeNull());
      expect(document.querySelector('[data-session-rail-dock="true"]')).toBeNull();
    } finally {
      await mounted.cleanup();
    }
  });

  it("stacks the session rail under an authored plan in the shared right column", async () => {
    useUiStateStore.setState({ sessionRailDocked: true });
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot: createSnapshotWithSavedPlan(),
    });

    try {
      await vi.waitFor(() => {
        expect(document.querySelector('button[aria-label="Close plan sidebar"]')).not.toBeNull();
        expect(findSessionRail()).not.toBeNull();
      });
      expect(document.querySelector('[data-chat-right-column="true"]')).not.toBeNull();
      await vi.waitFor(expectEmptyScheduledSessionRailTasks);
    } finally {
      await mounted.cleanup();
    }
  });

  it.for([
    ["started", "wide", WIDE_FOOTER_VIEWPORT],
    ["started", "mobile", COMPACT_FOOTER_VIEWPORT],
    ["new", "wide", WIDE_FOOTER_VIEWPORT],
    ["new", "mobile", COMPACT_FOOTER_VIEWPORT],
  ] as const)(
    "omits the workspace and branch toolbar in a %s chat on %s layouts",
    async ([state, _label, viewport], testContext) => {
      const owner = createChatViewCallerOwner(testContext, mountChatView, {
        label: "composer-workspace",
      });
      await owner.run(async () => {
        if (state === "new") setDraftThreadWithoutWorktree();
        await owner.mount({
          viewport,
          snapshot:
            state === "new"
              ? createDraftOnlySnapshot()
              : createSnapshotForTargetUser({
                  targetMessageId: "msg-user-started-workspace-toolbar" as MessageId,
                  targetText: "started chat workspace toolbar",
                }),
        });

        await owner.own("controls", waitForComposerEditor);
        if (state === "started") {
          // The tail opens followed, so its newest message proves the started
          // chat has rendered before asserting the toolbar's absence.
          await owner.own("value", () =>
            waitForElement(
              () => document.querySelector('[data-message-id="msg-assistant-21"]'),
              "Unable to find the started chat's newest message.",
            ),
          );
        }

        owner.assertActive();
        const toolbarLabels = ["Local checkout", "Worktree", "Current checkout", "main"];
        for (const label of toolbarLabels) {
          expect(
            Array.from(document.querySelectorAll<HTMLElement>("button, span")).some(
              (element) => element.textContent?.trim() === label,
            ),
          ).toBe(false);
        }
      });
    },
  );

  it("keeps dismiss-only composer banners aligned on mobile", async () => {
    const mounted = await mountChatView({
      viewport: COMPACT_FOOTER_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-mobile-version-banner" as MessageId,
        targetText: "mobile version banner",
      }),
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          environment: {
            ...nextFixture.serverConfig.environment,
            serverVersion: "9.9.9",
          },
        };
      },
    });

    try {
      const banner = await waitForElement(
        () =>
          Array.from(document.querySelectorAll<HTMLElement>('[data-slot="alert"]')).find(
            (element) => element.textContent?.includes("Client and server versions differ"),
          ) ?? null,
        "Unable to find version mismatch banner.",
      );
      const title = banner.querySelector<HTMLElement>('[data-slot="alert-title"]');
      const description = banner.querySelector<HTMLElement>('[data-slot="alert-description"]');
      const dismissButton = banner.querySelector<HTMLButtonElement>(
        'button[aria-label="Dismiss version mismatch warning"]',
      );

      expect(title).toBeTruthy();
      expect(description).toBeTruthy();
      expect(dismissButton).toBeTruthy();
      expect(dismissButton!.getBoundingClientRect().top).toBeLessThan(
        description!.getBoundingClientRect().top,
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("re-expands the bootstrap project using its logical key", async () => {
    useUiStateStore.setState({
      projectExpandedById: {
        [PROJECT_LOGICAL_KEY]: false,
      },
      projectOrder: [PROJECT_LOGICAL_KEY],
      threadLastVisitedAtById: {},
    });

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-bootstrap-project-expand" as MessageId,
        targetText: "bootstrap project expand",
        history: "essential",
      }),
    });

    try {
      await vi.waitFor(
        () => {
          expect(useUiStateStore.getState().projectExpandedById[PROJECT_LOGICAL_KEY]).toBe(true);
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("shows an explicit empty state for projects without threads in the sidebar", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createDraftOnlySnapshot(),
    });

    try {
      // The standalone Chats catalog can show the same short empty line, so
      // scope this to the project's own empty row.
      await expect
        .element(page.getByTestId("sidebar-project-empty-chats").getByText("No chats yet"))
        .toBeInTheDocument();
    } finally {
      await mounted.cleanup();
    }
  });

  it("does not render local editor open controls for draft threads", async () => {
    setDraftThreadWithoutWorktree();

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createDraftOnlySnapshot(),
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          availableEditors: ["vscode"],
        };
      },
    });

    try {
      await waitForServerConfigToApply();
      const hasOpenButton = Array.from(document.querySelectorAll("button")).some(
        (button) => button.textContent?.trim() === "Open",
      );
      const hasOpenPickerButton =
        document.querySelector('button[aria-label="Copy options"]') !== null;

      expect(hasOpenButton).toBe(false);
      expect(hasOpenPickerButton).toBe(false);
      expect(wsRequests.some((request) => request._tag === WS_METHODS.shellOpenInEditor)).toBe(
        false,
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("shows the source update badge beside Settings when the tracked branch is behind", async () => {
    const sourceUpdateState: DesktopSourceUpdateState = {
      status: "behind",
      branch: "dev",
      trackedBranch: "dev",
      runtimeHash: "1111111111111111111111111111111111111111",
      localHash: "1111111111111111111111111111111111111111",
      remoteHash: "2222222222222222222222222222222222222222",
      mergeBaseHash: "1111111111111111111111111111111111111111",
      dirty: false,
      checkedAt: "2026-06-02T00:00:00.000Z",
      message: null,
    };
    window.desktopBridge = createDesktopBridgeForChatViewTests(sourceUpdateState);

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: MessageId.make("titlebar-preview"),
        targetText: "Move the tabs into the top window bar.",
      }),
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          availableEditors: ["vscode"],
        };
      },
    });

    try {
      await waitForServerConfigToApply();
      const updateBadge = await waitForElement(
        () =>
          Array.from(document.querySelectorAll("[data-cafe-source-update-badge]")).find(
            (element) => element.textContent?.trim() === "Newer dev",
          ) as HTMLElement | null,
        "Unable to find passive source update badge.",
      );
      expect(updateBadge.getAttribute("title")).toContain("Newer origin/dev commit available");
      expect(updateBadge.closest('[data-sidebar="menu-item"]')?.textContent).toContain("Settings");
      expect(updateBadge.closest('[data-chat-view-header="true"]')).toBeNull();
      expect(
        document.querySelector('[data-slot="sidebar-header"] [data-cafe-dev-badge]'),
      ).toBeNull();
      expect(
        document.querySelector('[data-chat-view-header="true"] button[aria-label="Copy options"]'),
      ).toBeNull();
      expect(
        document.querySelector('[data-chat-view-header="true"] .desk-group-bar'),
      ).not.toBeNull();
      await page.screenshot({
        path: "../../../../.explorations/titlebar-visual/source-badge-footer.png",
      });
      await page.getByRole("tab").first().click({ button: "right" });
      await expect.element(page.getByRole("menuitem", { name: "Open", exact: true })).toBeVisible();
      await page.getByRole("menuitem", { name: "Open", exact: true }).hover();
      await expect
        .element(page.getByRole("menuitem", { name: "VS Code", exact: true }))
        .toBeVisible();
      await page.screenshot({
        path: "../../../../.explorations/titlebar-visual/open-context-menu.png",
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("shows a passive rebuild badge when the checkout hash differs from the running build", async () => {
    setDraftThreadWithoutWorktree();
    const sourceUpdateState: DesktopSourceUpdateState = {
      status: "current",
      branch: "dev",
      trackedBranch: "dev",
      runtimeHash: "1111111111111111111111111111111111111111",
      localHash: "2222222222222222222222222222222222222222",
      remoteHash: "2222222222222222222222222222222222222222",
      mergeBaseHash: "2222222222222222222222222222222222222222",
      dirty: false,
      checkedAt: "2026-06-02T00:00:00.000Z",
      message: "This checkout is current with origin.",
    };
    window.desktopBridge = createDesktopBridgeForChatViewTests(sourceUpdateState);

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createDraftOnlySnapshot(),
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          availableEditors: ["vscode"],
        };
      },
    });

    try {
      await waitForServerConfigToApply();
      const updateBadge = await waitForElement(
        () =>
          Array.from(document.querySelectorAll("[data-cafe-source-update-badge]")).find(
            (element) => element.textContent?.trim() === "Rebuild to apply (dev)",
          ) as HTMLElement | null,
        "Unable to find passive rebuild badge.",
      );
      expect(updateBadge.getAttribute("title")).toContain("Rebuild and restart to apply dev");
      expect(updateBadge.closest('[data-sidebar="menu-item"]')?.textContent).toContain("Settings");
      expect(
        document.querySelector('[data-slot="sidebar-header"] [data-cafe-dev-badge]'),
      ).toBeNull();
    } finally {
      await mounted.cleanup();
    }
  });

  it("bootstraps the first draft turn without a desktop-control request", async (testContext) => {
    const owner = createChatViewCallerOwner(testContext, mountChatView, {
      label: "composer-workspace",
    });
    await owner.run(async () => {
      useComposerDraftStore.setState({
        draftThreadsByThreadKey: {
          [THREAD_KEY]: {
            threadId: THREAD_ID,
            environmentId: LOCAL_ENVIRONMENT_ID,
            projectId: PROJECT_ID,
            logicalProjectKey: PROJECT_DRAFT_KEY,
            createdAt: NOW_ISO,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          },
        },
        logicalProjectDraftThreadKeyByLogicalProjectKey: {
          [PROJECT_DRAFT_KEY]: THREAD_KEY,
        },
      });

      await owner.mount({
        viewport: DEFAULT_VIEWPORT,
        snapshot: withProjectScripts(createDraftOnlySnapshot(), [
          {
            id: "setup",
            name: "Setup",
            command: "yarn install --immutable",
            icon: "configure",
            runOnWorktreeCreate: true,
          },
        ]),
        resolveRpc: (body) => {
          if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
            return {
              sequence: chatViewFixture.fixture.snapshot.snapshotSequence + 1,
            };
          }
          return undefined;
        },
      });

      await owner.own("controls", () =>
        expect
          .element(page.getByRole("button", { name: "Computer use", exact: true }))
          .not.toBeInTheDocument(),
      );
      expect(
        wsRequests.some((request) => request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand),
      ).toBe(false);
      useComposerDraftStore.getState().setPrompt(THREAD_REF, "Ship it");
      await owner.own("layout", waitForLayout);

      const sendButton = await owner.own("controls", waitForSendButton);
      owner.assertActive();
      expect(sendButton.disabled).toBe(false);
      sendButton.click();

      await owner.own("value", () =>
        vi.waitFor(
          () => {
            const dispatchRequest = wsRequests.find(
              (request) => request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand,
            ) as
              | {
                  _tag: string;
                  type?: string;
                  bootstrap?: {
                    createThread?: { projectId?: string };
                  };
                }
              | undefined;
            expect(dispatchRequest).toMatchObject({
              _tag: ORCHESTRATION_WS_METHODS.dispatchCommand,
              type: "thread.turn.start",
              bootstrap: {
                createThread: {
                  projectId: PROJECT_ID,
                },
              },
            });
          },
          { timeout: 8_000, interval: 16 },
        ),
      );

      expect(wsRequests.some((request) => request._tag === "glide.control")).toBe(false);
    });
  });

  it("keeps custom provider instance ids when bootstrapping a local draft thread", async () => {
    setDraftThreadWithoutWorktree();
    const openRouterInstanceId = ProviderInstanceId.make("claude_openrouter");
    const openRouterSelection = createModelSelection(openRouterInstanceId, "openai/gpt-5.5");
    useComposerDraftStore.getState().setModelSelection(THREAD_REF, openRouterSelection);

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createDraftOnlySnapshot(),
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          providers: [
            ...nextFixture.serverConfig.providers,
            {
              driver: ProviderDriverKind.make("claudeAgent"),
              instanceId: ProviderInstanceId.make("claudeAgent"),
              enabled: true,
              installed: true,
              version: "2.1.117",
              status: "ready",
              auth: { status: "authenticated" },
              checkedAt: NOW_ISO,
              models: [
                {
                  slug: "claude-opus-4-7",
                  name: "Claude Opus 4.7",
                  isCustom: false,
                  capabilities: createModelCapabilities({ optionDescriptors: [] }),
                },
              ],
              slashCommands: [],
              skills: [],
            },
            {
              driver: ProviderDriverKind.make("claudeAgent"),
              instanceId: openRouterInstanceId,
              displayName: "Claude OpenRouter",
              enabled: true,
              installed: true,
              version: "2.1.117",
              status: "ready",
              auth: { status: "authenticated" },
              checkedAt: NOW_ISO,
              models: [
                {
                  slug: "claude-opus-4-7",
                  name: "Claude Opus 4.7",
                  isCustom: false,
                  capabilities: createModelCapabilities({ optionDescriptors: [] }),
                },
              ],
              slashCommands: [],
              skills: [],
            },
          ],
          settings: {
            ...nextFixture.serverConfig.settings,
            providerInstances: {
              ...nextFixture.serverConfig.settings.providerInstances,
              [openRouterInstanceId]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                displayName: "Claude OpenRouter",
                config: { customModels: ["openai/gpt-5.5"] },
              },
            },
          },
        };
      },
      resolveRpc: (body) => {
        if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
          return {
            sequence: chatViewFixture.fixture.snapshot.snapshotSequence + 1,
          };
        }
        return undefined;
      },
    });

    try {
      useComposerDraftStore.getState().setPrompt(THREAD_REF, "Hello there");
      await waitForLayout();

      const sendButton = await waitForSendButton();
      expect(sendButton.disabled).toBe(false);
      sendButton.click();

      await vi.waitFor(
        () => {
          const turnStartRequest = wsRequests.find(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "thread.turn.start",
          ) as
            | {
                modelSelection?: { instanceId?: string; model?: string };
                bootstrap?: {
                  createThread?: {
                    modelSelection?: { instanceId?: string; model?: string };
                  };
                };
              }
            | undefined;

          expect(turnStartRequest?.modelSelection).toMatchObject({
            instanceId: openRouterInstanceId,
            model: "openai/gpt-5.5",
          });
          expect(turnStartRequest?.bootstrap?.createThread?.modelSelection).toMatchObject({
            instanceId: openRouterInstanceId,
            model: "openai/gpt-5.5",
          });
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("dispatches Sol Ultra from the exact custom Codex instance", async () => {
    setDraftThreadWithoutWorktree();
    const zkmInstanceId = ProviderInstanceId.make("codex_codex_astrea_zkm");
    const solModel = {
      slug: "gpt-5.6-sol",
      name: "GPT-5.6-Sol",
      isCustom: false,
      capabilities: createModelCapabilities({
        optionDescriptors: [
          {
            id: "reasoningEffort",
            label: "Reasoning",
            type: "select" as const,
            currentValue: "low",
            options: [
              { id: "low", label: "Low", isDefault: true },
              { id: "ultra", label: "Ultra" },
            ],
          },
        ],
      }),
    };

    // Reproduce the historical failure shape: the default Codex bucket has
    // Low while the selected custom account explicitly has Ultra. Reading
    // traits through the driver-kind key would send Low for the ZKM turn.
    useComposerDraftStore
      .getState()
      .setModelSelection(
        THREAD_REF,
        createModelSelection(ProviderInstanceId.make("codex"), solModel.slug, [
          { id: "reasoningEffort", value: "low" },
        ]),
      );
    useComposerDraftStore
      .getState()
      .setModelSelection(
        THREAD_REF,
        createModelSelection(zkmInstanceId, solModel.slug, [
          { id: "reasoningEffort", value: "ultra" },
        ]),
      );

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createDraftOnlySnapshot(),
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          providers: [
            ...nextFixture.serverConfig.providers,
            {
              driver: ProviderDriverKind.make("codex"),
              instanceId: zkmInstanceId,
              displayName: "Codex Astrea ZKM",
              enabled: true,
              installed: true,
              version: "0.144.6",
              status: "ready",
              auth: { status: "authenticated" },
              checkedAt: NOW_ISO,
              models: [solModel],
              slashCommands: [],
              skills: [],
            },
          ],
          settings: {
            ...nextFixture.serverConfig.settings,
            providerInstances: {
              ...nextFixture.serverConfig.settings.providerInstances,
              [zkmInstanceId]: {
                driver: ProviderDriverKind.make("codex"),
                displayName: "Codex Astrea ZKM",
              },
            },
          },
        };
      },
      resolveRpc: (body) => {
        if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
          return {
            sequence: chatViewFixture.fixture.snapshot.snapshotSequence + 1,
          };
        }
        return undefined;
      },
    });

    try {
      await mounted.setContainerSize(WIDE_FOOTER_VIEWPORT);
      await vi.waitFor(() => {
        const footer = document.querySelector<HTMLElement>('[data-chat-composer-footer="true"]');
        const optionsButton = footer?.querySelector<HTMLButtonElement>(
          'button[aria-label="More composer controls"]',
        );
        const traitsLabel = optionsButton?.querySelector<HTMLElement>(
          '[data-compact-composer-controls-label="true"]',
        );
        expect(footer?.dataset.chatComposerFooterCompact).toBe("false");
        expect(traitsLabel?.textContent).toBe("Ultra");
        expect(optionsButton?.textContent).not.toContain("Full access");
      });

      await mounted.setContainerSize(COMPACT_FOOTER_VIEWPORT);
      await vi.waitFor(() => {
        const footer = document.querySelector<HTMLElement>('[data-chat-composer-footer="true"]');
        const traitsLabel = document.querySelector<HTMLElement>(
          '[data-compact-composer-controls-label="true"]',
        );
        expect(footer?.dataset.chatComposerFooterCompact).toBe("true");
        expect(traitsLabel?.textContent).toBe("Ultra");
      });

      useComposerDraftStore.getState().setPrompt(THREAD_REF, "Keep this turn on Ultra");
      await waitForLayout();

      const sendButton = await waitForSendButton();
      expect(sendButton.disabled).toBe(false);
      sendButton.click();

      await vi.waitFor(
        () => {
          const turnStartRequest = wsRequests.find(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "thread.turn.start",
          ) as
            | {
                modelSelection?: {
                  instanceId?: string;
                  model?: string;
                  options?: ReadonlyArray<{ id?: string; value?: string | boolean }>;
                };
              }
            | undefined;

          expect(turnStartRequest?.modelSelection).toMatchObject({
            instanceId: zkmInstanceId,
            model: "gpt-5.6-sol",
            options: expect.arrayContaining([{ id: "reasoningEffort", value: "ultra" }]),
          });
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("uses the current checkout on an empty server chat's first send", async (testContext) => {
    const owner = createChatViewCallerOwner(testContext, mountChatView, {
      label: "composer-workspace",
    });
    await owner.run(async () => {
      const snapshot = addThreadToSnapshot(createDraftOnlySnapshot(), THREAD_ID);
      await owner.mount({
        viewport: DEFAULT_VIEWPORT,
        snapshot: {
          ...snapshot,
          threads: snapshot.threads.map((thread) =>
            thread.id === THREAD_ID ? Object.assign({}, thread, { session: null }) : thread,
          ),
        },
        resolveRpc: (body) => {
          if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
            return {
              sequence: chatViewFixture.fixture.snapshot.snapshotSequence + 1,
            };
          }
          return undefined;
        },
      });

      await owner.own("controls", waitForComposerEditor);
      owner.assertActive();
      useComposerDraftStore.getState().setPrompt(THREAD_REF, "Ship it");
      await owner.own("layout", waitForLayout);

      const sendButton = await owner.own("controls", waitForSendButton);
      owner.assertActive();
      expect(sendButton.disabled).toBe(false);
      sendButton.click();

      await owner.own("value", () =>
        vi.waitFor(
          () => {
            const turnStartRequest = wsRequests.find(
              (request) =>
                request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                request.type === "thread.turn.start",
            ) as { bootstrap?: unknown } | undefined;

            expect(turnStartRequest).toMatchObject({
              _tag: ORCHESTRATION_WS_METHODS.dispatchCommand,
              type: "thread.turn.start",
              threadId: THREAD_ID,
            });
            expect(turnStartRequest?.bootstrap).toBeUndefined();
          },
          { timeout: 8_000, interval: 16 },
        ),
      );
    });
  });

  it("shows the send state once bootstrap dispatch is in flight", async () => {
    useComposerDraftStore.setState({
      draftThreadsByThreadKey: {
        [THREAD_KEY]: {
          threadId: THREAD_ID,
          environmentId: LOCAL_ENVIRONMENT_ID,
          projectId: PROJECT_ID,
          logicalProjectKey: PROJECT_DRAFT_KEY,
          createdAt: NOW_ISO,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: "main",
          worktreePath: null,
        },
      },
      logicalProjectDraftThreadKeyByLogicalProjectKey: {
        [PROJECT_DRAFT_KEY]: THREAD_KEY,
      },
    });

    let resolveDispatch!: (value: { sequence: number }) => void;
    const dispatchPromise = new Promise<{ sequence: number }>((resolve) => {
      resolveDispatch = resolve;
    });

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: withProjectScripts(createDraftOnlySnapshot(), [
        {
          id: "setup",
          name: "Setup",
          command: "yarn install --immutable",
          icon: "configure",
          runOnWorktreeCreate: true,
        },
      ]),
      resolveRpc: (body) => {
        if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
          return dispatchPromise;
        }
        return undefined;
      },
    });

    try {
      useComposerDraftStore.getState().setPrompt(THREAD_REF, "Ship it");
      await waitForLayout();

      const sendButton = await waitForSendButton();
      expect(sendButton.disabled).toBe(false);
      sendButton.click();

      await vi.waitFor(
        () => {
          expect(
            wsRequests.some((request) => request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand),
          ).toBe(true);
          expect(document.querySelector('button[aria-label="Sending"]')).toBeTruthy();
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      resolveDispatch({ sequence: chatViewFixture.fixture.snapshot.snapshotSequence + 1 });
      await mounted.cleanup();
    }
  });

  it("keeps one rejected direct message in place and retries it there until it is sent", async () => {
    const messageText = "Retry this exact direct message";
    const privateRequestId = "synthetic-private-provider-receipt";
    const repeatedFailure = `stream disconnected before completion: request ID ${privateRequestId}`;
    let turnStartAttempts = 0;
    const dispatchedMessageTexts: string[] = [];
    const toastSpy = vi.spyOn(toastManager, "add");
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-direct-send-retry" as MessageId,
        targetText: "direct send retry target",
      }),
      resolveRpc: (body) => {
        if (
          body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
          body.type === "thread.turn.start"
        ) {
          turnStartAttempts += 1;
          const message = body.message as { text?: unknown } | undefined;
          if (typeof message?.text === "string") {
            dispatchedMessageTexts.push(message.text);
          }
          if (turnStartAttempts <= 2) {
            return failBrowserWsRpc(
              new OrchestrationDispatchCommandError({ message: repeatedFailure }),
            );
          }
        }
        if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
          return {
            sequence: chatViewFixture.fixture.snapshot.snapshotSequence + turnStartAttempts + 1,
          };
        }
        return undefined;
      },
    });

    const findOptimisticMessage = () =>
      Array.from(document.querySelectorAll<HTMLElement>('[data-message-role="user"]')).filter(
        (element) => element.textContent?.includes(messageText),
      );
    const deliveryStatus = () =>
      document.querySelector<HTMLElement>('[data-message-delivery-status="error"]');
    const composerText = () =>
      document.querySelector<HTMLElement>('[data-testid="composer-editor"]')?.textContent ?? "";

    try {
      useComposerDraftStore.getState().setPrompt(THREAD_REF, messageText);
      await waitForLayout();

      (await waitForSendButton()).click();
      await vi.waitFor(
        () => {
          expect(turnStartAttempts).toBe(1);
          expect(findOptimisticMessage()).toHaveLength(1);
          expect(document.querySelectorAll('[data-message-send-failed="true"]')).toHaveLength(1);
          expect(deliveryStatus()?.textContent).toContain("Not sent");
          // The bubble owns the failure: no restored duplicate draft, no
          // banner and no toast repeat it.
          expect(composerText()).toBe("");
          expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt ?? "").toBe(
            "",
          );
          expect(document.querySelector('button[aria-label="Dismiss error"]')).toBeNull();
          expect(findSendFailureToastTitle()).toBeNull();
          expect(document.body.textContent).not.toContain(privateRequestId);
          expect(
            [...document.querySelectorAll("[title]")].some((element) =>
              element.getAttribute("title")?.includes(privateRequestId),
            ),
          ).toBe(false);
        },
        { timeout: 8_000, interval: 16 },
      );

      // Retry happens on the same bubble and counts attempts instead of
      // adding another failed copy.
      await page.getByRole("button", { name: "Retry", exact: true }).click();
      await vi.waitFor(
        () => {
          expect(turnStartAttempts).toBe(2);
          expect(findOptimisticMessage()).toHaveLength(1);
          expect(document.querySelectorAll('[data-message-send-failed="true"]')).toHaveLength(1);
          expect(deliveryStatus()?.textContent).toContain("2 attempts");
          expect(composerText()).toBe("");
        },
        { timeout: 8_000, interval: 16 },
      );

      // Retrying is explicit input for this message only; a new draft stays.
      await page.getByTestId("composer-editor").fill("Keep my new draft");
      await vi.waitFor(() =>
        expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt).toBe(
          "Keep my new draft",
        ),
      );
      await page.getByRole("button", { name: "Retry", exact: true }).click();
      await vi.waitFor(
        () => {
          expect(turnStartAttempts).toBe(3);
          expect(dispatchedMessageTexts).toEqual([messageText, messageText, messageText]);
          expect(findOptimisticMessage()).toHaveLength(1);
          expect(document.querySelector('[data-message-send-failed="true"]')).toBeNull();
          expect(document.querySelector("[data-message-delivery-status]")).toBeNull();
          expect(composerText()).toBe("Keep my new draft");
          expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt).toBe(
            "Keep my new draft",
          );
        },
        { timeout: 8_000, interval: 16 },
      );
      expect(toastSpy).not.toHaveBeenCalledWith(
        expect.objectContaining({ title: "Message was not sent" }),
      );
    } finally {
      toastSpy.mockRestore();
      await mounted.cleanup();
    }
  });

  it("edits or deletes an unsent direct message without sending it", async (context) => {
    const owner = createChatViewCallerOwner(context, mountChatView, {
      label: "failed-message-resend",
    });
    const messageText = "Unsent direct message to edit";
    let turnStartAttempts = 0;
    await owner.run(async () => {
      await owner.mount({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-direct-send-edit" as MessageId,
          targetText: "direct send edit target",
          // This journey exercises the local outbox. Keep the real target and
          // tail in view without unrelated history moving the action buttons.
          history: "essential",
        }),
        resolveRpc: (body) => {
          if (
            body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
            body.type === "thread.turn.start"
          ) {
            turnStartAttempts += 1;
            return failBrowserWsRpc(
              new OrchestrationDispatchCommandError({ message: "Synthetic rejection" }),
            );
          }
          return undefined;
        },
      });
      const editor = page.getByTestId("composer-editor");
      const failedRows = () => document.querySelectorAll('[data-message-send-failed="true"]');
      const checkDraft = (text: string) => {
        expect(editor.element().getAttribute("contenteditable")).toBe("true");
        expect(editor.element().textContent).toBe(text);
        expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt ?? "").toBe(
          text,
        );
      };

      // A failed bubble can mount before the send lock clears. Qualify the
      // actual editor and the controls belonging to this rejection together.
      const sendAndReject = async (attempt: number) => {
        await owner.own("send", () =>
          page.getByRole("button", { name: "Send message", exact: true }).click(),
        );
        return owner.own(attempt === 1 ? "first-row" : "second-row", () =>
          vi.waitFor(
            () => {
              expect(turnStartAttempts).toBe(attempt);
              expect(failedRows()).toHaveLength(1);
              const bubble = failedRows()[0]!;
              expect(bubble.textContent).toContain(messageText);
              checkDraft("");
              const status = bubble
                .closest("[data-message-id]")
                ?.querySelector<HTMLElement>('[data-message-delivery-status="error"]');
              expect(status).toBeTruthy();
              return page.elementLocator(status!);
            },
            { timeout: 8_000, interval: 16 },
          ),
        );
      };

      useComposerDraftStore.getState().setPrompt(THREAD_REF, messageText);
      const first = await sendAndReject(1);
      // Edit waits for an empty composer so it never overwrites a new draft.
      const edit = first.getByRole("button", { name: "Edit", exact: true });
      // Empty fill selects and deletes in separate native steps. Lexical can
      // reconcile the selection in between. Use one real key at an observed
      // caret so both eligibility transitions exercise the ordinary editor.
      await owner.own("draft", () => editor.fill("x"));
      await owner.own("controls", () =>
        vi.waitFor(
          () => {
            checkDraft("x");
            expect(edit.element().matches(":disabled")).toBe(true);
            expect(readComposerCaretText(editor.element() as HTMLElement)).toEqual({
              beforeCaret: "x",
              afterCaret: "",
            });
          },
          { timeout: 8_000, interval: 16 },
        ),
      );
      await owner.own("draft-cleared", () => userEvent.keyboard("{Backspace}"));
      await owner.own("controls", () =>
        vi.waitFor(
          () => {
            checkDraft("");
            expect(edit.element().matches(":enabled")).toBe(true);
          },
          { timeout: 8_000, interval: 16 },
        ),
      );
      await owner.own("input", () => edit.click());
      await owner.own("value", () =>
        vi.waitFor(
          () => {
            expect(failedRows()).toHaveLength(0);
            checkDraft(messageText);
          },
          { timeout: 8_000, interval: 16 },
        ),
      );
      expect(turnStartAttempts).toBe(1);

      const second = await sendAndReject(2);
      await owner.own("input", () =>
        second.getByRole("button", { name: "Delete", exact: true }).click(),
      );
      await owner.own("closed", () =>
        vi.waitFor(() => expect(failedRows()).toHaveLength(0), {
          timeout: 8_000,
          interval: 16,
        }),
      );
      checkDraft("");
      expect(turnStartAttempts).toBe(2);
    });
  });

  it("restores composer focus after a send completes", async () => {
    let resolveDispatch!: (value: { sequence: number }) => void;
    let dispatchResolved = false;
    const dispatchPromise = new Promise<{ sequence: number }>((resolve) => {
      resolveDispatch = resolve;
    });

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-focus-after-send" as MessageId,
        targetText: "focus after send target",
      }),
      resolveRpc: (body) => {
        if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
          return dispatchPromise;
        }
        return undefined;
      },
    });

    try {
      useComposerDraftStore.getState().setPrompt(THREAD_REF, "Keep the composer focused");
      await waitForLayout();

      const editor = await waitForComposerEditor();
      editor.focus();
      await waitForLayout();
      expect(document.activeElement).toBe(editor);

      const sendButton = await waitForSendButton();
      expect(sendButton.disabled).toBe(false);
      sendButton.click();

      await vi.waitFor(
        () => {
          expect(
            wsRequests.some((request) => request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand),
          ).toBe(true);
          expect(document.querySelector('button[aria-label="Sending"]')).toBeTruthy();
          const currentEditor = document.querySelector<HTMLElement>(
            '[data-testid="composer-editor"]',
          );
          expect(currentEditor?.getAttribute("contenteditable")).toBe("false");
        },
        { timeout: 8_000, interval: 16 },
      );

      const acknowledgedTurnId = "turn-focus-after-send" as TurnId;
      const baseThread = chatViewFixture.fixture.snapshot.threads[0]!;
      const baseSession = baseThread.session!;
      const acknowledgedThread: OrchestrationReadModel["threads"][number] = {
        ...baseThread,
        latestTurn: {
          turnId: acknowledgedTurnId,
          state: "running" as const,
          requestedAt: isoAt(1_000),
          startedAt: isoAt(1_001),
          completedAt: null,
          assistantMessageId: null,
        },
        session: {
          ...baseSession,
          status: "running" as const,
          activeTurnId: acknowledgedTurnId,
          updatedAt: isoAt(1_001),
        },
        updatedAt: isoAt(1_001),
      };
      chatViewFixture.fixture.snapshot = {
        ...chatViewFixture.fixture.snapshot,
        snapshotSequence: chatViewFixture.fixture.snapshot.snapshotSequence + 1,
        threads: [acknowledgedThread],
      };
      dispatchResolved = true;
      resolveDispatch({ sequence: chatViewFixture.fixture.snapshot.snapshotSequence });
      rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
        kind: "snapshot",
        snapshot: {
          snapshotSequence: chatViewFixture.fixture.snapshot.snapshotSequence,
          thread: acknowledgedThread,
        },
      });

      await vi.waitFor(
        () => {
          const currentEditor = document.querySelector<HTMLElement>(
            '[data-testid="composer-editor"]',
          );
          expect(currentEditor?.getAttribute("contenteditable")).toBe("true");
          expect(document.activeElement).toBe(currentEditor);
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      if (!dispatchResolved) {
        resolveDispatch({ sequence: chatViewFixture.fixture.snapshot.snapshotSequence + 1 });
      }
      await mounted.cleanup();
    }
  });

  it.for([
    { provider: "codex", sessionStatus: "ready" },
    { provider: "claudeAgent", sessionStatus: "ready" },
    { provider: "codex", sessionStatus: "running" },
    { provider: "claudeAgent", sessionStatus: "running" },
  ] as const)(
    "sends an image without text to $provider in a $sessionStatus chat",
    async ({ provider, sessionStatus }, testContext) => {
      let restorePicker: (() => void) | undefined;
      const owner = createChatViewCallerOwner(testContext, mountChatView, {
        label: "image-only-send",
        afterUnmount: () => {
          restorePicker?.();
        },
      });
      await owner.run(async () => {
        await owner.mount({
          viewport: DEFAULT_VIEWPORT,
          snapshot: createSnapshotForTargetUser({
            targetMessageId: "msg-user-attach-image" as MessageId,
            targetText: "attach image target",
            provider,
            sessionStatus,
          }),
          resolveRpc: (body) =>
            body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand
              ? { sequence: chatViewFixture.fixture.snapshot.snapshotSequence + 1 }
              : undefined,
          configureFixture: (nextFixture) => {
            nextFixture.serverConfig = {
              ...nextFixture.serverConfig,
              providers: [
                {
                  ...nextFixture.serverConfig.providers[0]!,
                  driver: ProviderDriverKind.make(provider),
                  instanceId: ProviderInstanceId.make(provider),
                },
              ],
            };
          },
        });

        await owner.own("editor", () => waitForComposerEditor());

        const attachButton = await owner.own("picker", () =>
          waitForElement(
            () =>
              document.querySelector<HTMLButtonElement>(
                '[data-chat-composer-form="true"] button[aria-label="Attach files or images"]',
              ),
            "Unable to find composer attach-image button.",
          ),
        );

        const fileInput = document.querySelector<HTMLInputElement>(
          '[data-chat-composer-form="true"] input[type="file"]',
        );
        expect(fileInput).toBeTruthy();
        expect(fileInput!.accept).toBe("");
        expect(fileInput!.multiple).toBe(true);

        // Tapping the button forwards to the hidden file input's native picker.
        let pickerOpened = false;
        const originalClick = fileInput!.click.bind(fileInput!);
        const ownedPickerClick = () => {
          pickerOpened = true;
        };
        restorePicker = () => {
          // Restore only this exact fixture's override, after admitted actions
          // drain; the original normal-path restoration remains below.
          if (fileInput!.click === ownedPickerClick) fileInput!.click = originalClick;
        };
        owner.assertActive();
        fileInput!.click = ownedPickerClick;
        attachButton.click();
        owner.mark("picker");
        expect(pickerOpened).toBe(true);
        fileInput!.click = originalClick;

        // Simulate the user choosing a file from the native picker.
        const transfer = new DataTransfer();
        transfer.items.add(
          new File([new Uint8Array([1, 2, 3, 4])], "diagram.png", { type: "image/png" }),
        );
        fileInput!.files = transfer.files;
        fileInput!.dispatchEvent(new Event("change", { bubbles: true }));

        // The chosen image shows up in the composer preview strip.
        await owner.own("preview", () =>
          waitForElement(
            () =>
              document.querySelector<HTMLButtonElement>('button[aria-label="Preview diagram.png"]'),
            "Unable to find attached image preview.",
          ),
        );
        await owner.own("attachments", () =>
          waitForElement(
            () =>
              document.querySelector<HTMLButtonElement>('button[aria-label="Remove diagram.png"]'),
            "Unable to find attached image remove control.",
          ),
        );

        await owner.own("send", () =>
          page
            .getByRole("button", {
              name: sessionStatus === "running" ? "Queue message" : "Send message",
              exact: true,
            })
            .click(),
        );
        if (sessionStatus === "running") {
          await owner.own("draft", () =>
            vi.waitFor(() => {
              const saved = createFollowUpQueuePersistence().load(LOCAL_ENVIRONMENT_ID);
              expect(saved.ok && saved.value.pending[0]).toMatchObject({
                promptText: "",
                images: [{ name: "diagram.png" }],
              });
            }),
          );
          expect(wsRequests.some((request) => request.type === "thread.turn.start")).toBe(false);
          const readyThread = {
            ...chatViewFixture.fixture.snapshot.threads[0]!,
            session: {
              ...chatViewFixture.fixture.snapshot.threads[0]!.session!,
              status: "ready" as const,
            },
          };
          chatViewFixture.fixture.snapshot = {
            ...chatViewFixture.fixture.snapshot,
            snapshotSequence: chatViewFixture.fixture.snapshot.snapshotSequence + 1,
            threads: [readyThread],
          };
          rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
            kind: "snapshot",
            snapshot: {
              snapshotSequence: chatViewFixture.fixture.snapshot.snapshotSequence,
              thread: readyThread,
            },
          });
          owner.mark("snapshot");
        }
        await owner.own("request", () =>
          vi.waitFor(
            () => {
              const requests = wsRequests.filter((request) => request.type === "thread.turn.start");
              expect(requests).toHaveLength(1);
              expect(requests[0]).toMatchObject({
                message: {
                  text: "",
                  attachments: [
                    {
                      type: "image",
                      name: "diagram.png",
                      dataUrl: "data:image/png;base64,AQIDBA==",
                    },
                  ],
                },
                modelSelection: { instanceId: provider },
              });
            },
            { timeout: 8_000, interval: 16 },
          ),
        );
        expect(document.body.textContent).not.toContain("User attached one or more images");
      });
    },
  );

  it("keeps attach button before model, thinking level visible, and clean editor bounds in expanded mobile composer without a Tasks pill", async () => {
    // Headless Chromium reports a fine pointer, so force the touch media query
    // the composer uses to detect on-screen-keyboard devices.
    const restoreTouchMediaQuery = forceOnScreenKeyboardMediaQuery();
    const mounted = await mountChatView({
      viewport: COMPACT_FOOTER_VIEWPORT,
      snapshot: createSnapshotWithRuntimeTaskProgress({ withAuthoredPlan: true }),
    });

    try {
      useComposerDraftStore
        .getState()
        .setPrompt(
          THREAD_REF,
          Array.from({ length: 10 }, (_, index) => `Mobile line ${index + 1}`).join("\n"),
        );
      await waitForLayout();

      const expandButton = await waitForElement(
        () => document.querySelector<HTMLButtonElement>('button[aria-label="Expand composer"]'),
        "Unable to find compact composer expand button.",
      );
      expandButton.click();

      const footer = await waitForElement(
        () => document.querySelector<HTMLElement>('[data-chat-composer-footer="true"]'),
        "Expected mobile composer footer to stay visible when expanded.",
      );
      expect(
        document.querySelector('[data-chat-composer-mobile-pending-actions="true"]'),
      ).toBeNull();
      expect(document.querySelector('[data-composer-task-progress-trigger="true"]')).toBeNull();
      expect(
        footer.querySelector(
          '[data-chat-composer-actions="right"] button[aria-label="Attach files or images"]',
        ),
      ).toBeNull();
      const modelPicker = footer.querySelector<HTMLElement>(
        '[data-chat-provider-model-picker="true"]',
      );
      const controlsButton = footer.querySelector<HTMLButtonElement>(
        'button[aria-label="More composer controls"]',
      );
      expect(modelPicker).not.toBeNull();
      expect(controlsButton).not.toBeNull();

      const footerAttachButton = await waitForElement(
        () =>
          footer.querySelector<HTMLButtonElement>('button[aria-label="Attach files or images"]'),
        "Unable to find left-side mobile attach-image button.",
      );
      const rightActions = footer.querySelector<HTMLElement>(
        '[data-chat-composer-actions="right"]',
      );
      expect(rightActions).not.toBeNull();
      await waitForElement(
        () => document.querySelector<HTMLButtonElement>('button[aria-label="Queue message"]'),
        "Unable to find queue button in running mobile composer.",
      );
      expect(footerAttachButton.getBoundingClientRect().right).toBeLessThanOrEqual(
        modelPicker!.getBoundingClientRect().left + 1,
      );

      const editor = await waitForComposerEditor();
      expect(editor.getBoundingClientRect().bottom).toBeLessThanOrEqual(
        footer.getBoundingClientRect().top + 1,
      );
      expect(controlsButton!.getBoundingClientRect().right).toBeLessThanOrEqual(
        rightActions!.getBoundingClientRect().left + 1,
      );

      const fileInput = document.querySelector<HTMLInputElement>(
        '[data-chat-composer-form="true"] input[type="file"]',
      );
      expect(fileInput).toBeTruthy();

      let pickerOpened = false;
      const originalClick = fileInput!.click.bind(fileInput!);
      fileInput!.click = () => {
        pickerOpened = true;
      };
      footerAttachButton.click();
      expect(pickerOpened).toBe(true);
      fileInput!.click = originalClick;
    } finally {
      await mounted.cleanup();
      restoreTouchMediaQuery();
    }
  });

  it("shows an attachment count pill in the collapsed mobile composer", async () => {
    const restoreTouchMediaQuery = forceOnScreenKeyboardMediaQuery();
    const mounted = await mountChatView({
      viewport: COMPACT_FOOTER_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-mobile-attachment-pill" as MessageId,
        targetText: "mobile attachment pill target",
      }),
    });

    try {
      const file = new File([new Uint8Array([1, 2, 3, 4])], "diagram.png", { type: "image/png" });
      useComposerDraftStore.getState().addImage(THREAD_REF, {
        type: "image",
        id: "composer-image-pill",
        name: "diagram.png",
        mimeType: "image/png",
        sizeBytes: file.size,
        previewUrl: URL.createObjectURL(file),
        file,
      });
      await waitForLayout();

      // Collapsed (keyboard down) hides the preview strip, so the count pill is
      // the only signal the attachment is still there.
      const pill = await waitForElement(
        () =>
          Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((button) =>
            button.getAttribute("aria-label")?.includes("1 attachment attached"),
          ) ?? null,
        "Unable to find collapsed-composer attachment pill.",
      );
      expect(pill.textContent).toContain("1 attachment");

      // Tapping it expands the composer so the attachment can be managed.
      pill.click();
      await vi.waitFor(
        () => {
          const editor = document.querySelector<HTMLElement>('[data-testid="composer-editor"]');
          expect(editor?.getAttribute("contenteditable")).toBe("true");
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
      restoreTouchMediaQuery();
    }
  });

  it("locks the composer while the provider session is starting", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-provider-starting" as MessageId,
        targetText: "provider starting",
        history: "essential",
        sessionStatus: "starting",
      }),
    });

    try {
      useComposerDraftStore.getState().setPrompt(THREAD_REF, "follow-up while starting");
      await waitForLayout();

      await vi.waitFor(
        () => {
          const connectingButton = document.querySelector<HTMLButtonElement>(
            'button[aria-label="Connecting"]',
          );
          expect(connectingButton).toBeTruthy();
          expect(connectingButton?.disabled).toBe(true);
          expect(connectingButton?.querySelector(".animate-spin")).toBeTruthy();

          const editor = document.querySelector<HTMLElement>('[data-testid="composer-editor"]');
          expect(editor).toBeTruthy();
          expect(editor?.getAttribute("contenteditable")).toBe("false");
        },
        { timeout: 8_000, interval: 16 },
      );
      await expect.element(page.getByText("Starting Codex...")).toBeVisible();
    } finally {
      await mounted.cleanup();
    }
  });

  it("uses normal keyboard navigation and sends former workflow commands as ordinary input", async (context) => {
    const caller = createChatViewCallerOwner(context, mountChatView, {
      label: "composer-single-workflow",
    });
    await caller.run(async () => {
      await caller.mount({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: MessageId.make("msg-user-single-workflow"),
          targetText: "Existing chat",
          history: "essential",
          runtimeMode: "full-access",
        }),
        resolveRpc: (body) =>
          body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand ? { sequence: 2 } : undefined,
      });
      const editor = await caller.own("editor", () => waitForComposerEditor());
      editor.focus();
      await caller.own("input", () => userEvent.keyboard("{Shift>}{Tab}{/Shift}"));
      expect(document.activeElement).not.toBe(editor);

      const prompt = page.getByTestId("composer-editor");
      await caller.own("prompt", () => prompt.fill("/"));
      await caller.own("picker", () => waitForComposerMenuItem("slash:model"));
      expect(document.querySelector('[data-composer-item-id="slash:plan"]')).toBeNull();
      expect(document.querySelector('[data-composer-item-id="slash:default"]')).toBeNull();

      await caller.own("prompt", () => prompt.fill("/plan"));
      const send = await caller.own("send-target", () => waitForSendButton());
      caller.assertActive();
      send.click();
      await caller.own("receipt", () =>
        vi.waitFor(() => {
          expect(wsRequests.find((body) => body.type === "thread.turn.start")).toMatchObject({
            threadId: THREAD_ID,
            runtimeMode: "full-access",
            interactionMode: "default",
            message: { text: "/plan", attachments: [] },
          });
        }),
      );
      expect(wsRequests.some((body) => body.type === "thread.interaction-mode.set")).toBe(false);
    });
  });

  it("surrounds selected plain text and preserves the inner selection for repeated wrapping", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-surround-basic" as MessageId,
        targetText: "surround basic",
        history: "essential",
      }),
    });

    try {
      useComposerDraftStore.getState().setPrompt(THREAD_REF, "selected");
      await waitForComposerText("selected");
      await setComposerSelectionByTextOffsets({ start: 0, end: "selected".length });
      await pressComposerKey("(");
      await waitForComposerText("(selected)");

      await pressComposerKey("[");
      await waitForComposerText("([selected])");
    } finally {
      await mounted.cleanup();
    }
  });

  it("leaves collapsed-caret typing unchanged for surround symbols", async () => {
    useComposerDraftStore.getState().setPrompt(THREAD_REF, "selected");

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-surround-collapsed" as MessageId,
        targetText: "surround collapsed",
        history: "essential",
      }),
    });

    try {
      await waitForComposerText("selected");
      await setComposerSelectionByTextOffsets({
        start: "selected".length,
        end: "selected".length,
      });
      await pressComposerKey("(");
      await waitForComposerText("selected(");
    } finally {
      await mounted.cleanup();
    }
  });

  it("supports symmetric and backward-selection surrounds", async () => {
    useComposerDraftStore.getState().setPrompt(THREAD_REF, "backward");

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-surround-backward" as MessageId,
        targetText: "surround backward",
        history: "essential",
      }),
    });

    try {
      await waitForComposerText("backward");
      await setComposerSelectionByTextOffsets({
        start: 0,
        end: "backward".length,
        direction: "backward",
      });
      await pressComposerKey("*");
      await waitForComposerText("*backward*");
    } finally {
      await mounted.cleanup();
    }
  });

  it("supports option-produced surround symbols like guillemets", async () => {
    useComposerDraftStore.getState().setPrompt(THREAD_REF, "quoted");

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-surround-guillemet" as MessageId,
        targetText: "surround guillemet",
        history: "essential",
      }),
    });

    try {
      await waitForComposerText("quoted");
      await setComposerSelectionByTextOffsets({ start: 0, end: "quoted".length });
      await pressComposerKey("«");
      await waitForComposerText("«quoted»");
    } finally {
      await mounted.cleanup();
    }
  });

  it("supports dead-key composition that resolves to another surround symbol without an extra undo step", async () => {
    useComposerDraftStore.getState().setPrompt(THREAD_REF, "quoted");

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-surround-dead-quote" as MessageId,
        targetText: "surround dead quote",
        history: "essential",
      }),
    });

    try {
      await waitForComposerText("quoted");
      await setComposerSelectionByTextOffsets({ start: 0, end: "quoted".length });
      const composerEditor = await waitForComposerEditor();
      composerEditor.focus();
      composerEditor.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Dead",
          bubbles: true,
          cancelable: true,
        }),
      );
      composerEditor.dispatchEvent(
        new InputEvent("beforeinput", {
          data: "'",
          inputType: "insertCompositionText",
          bubbles: true,
          cancelable: true,
        }),
      );
      const resolvedInputEvent = new InputEvent("beforeinput", {
        data: "'",
        inputType: "insertText",
        bubbles: true,
        cancelable: true,
      });
      composerEditor.dispatchEvent(resolvedInputEvent);
      expect(resolvedInputEvent.defaultPrevented).toBe(true);
      await waitForComposerText("'quoted'");
      await pressComposerUndo();
      await waitForComposerText("quoted");
    } finally {
      await mounted.cleanup();
    }
  });

  it("surrounds text after a skill token using the correct expanded offsets", async () => {
    useComposerDraftStore.getState().setPrompt(THREAD_REF, "hi $review-code there");

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-surround-after-mention" as MessageId,
        targetText: "surround after mention",
        history: "essential",
      }),
    });

    try {
      await vi.waitFor(
        () => {
          expect(document.body.textContent).toContain("Review Code");
        },
        { timeout: 8_000, interval: 16 },
      );
      await waitForComposerText("hi $review-code there");
      await setComposerSelectionByTextOffsets({
        start: "hi Review Code ".length,
        end: "hi Review Code there".length,
      });
      await pressComposerKey("(");
      await waitForComposerText("hi $review-code (there)");
    } finally {
      await mounted.cleanup();
    }
  });

  it("falls back to normal replacement when the selection includes a skill token", async () => {
    useComposerDraftStore.getState().setPrompt(THREAD_REF, "hi $review-code there ");

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-surround-token" as MessageId,
        targetText: "surround token",
        history: "essential",
      }),
    });

    try {
      await vi.waitFor(
        () => {
          expect(document.body.textContent).toContain("Review Code");
        },
        { timeout: 8_000, interval: 16 },
      );
      await selectAllComposerContent();
      await pressComposerKey("(");
      await waitForComposerText("(");
    } finally {
      await mounted.cleanup();
    }
  });

  it("replaces Stop with Send while a running turn has a follow-up draft", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-running-follow-up-send" as MessageId,
        targetText: "running follow-up send target",
        sessionStatus: "running",
      }),
    });

    try {
      const initialStopButton = await waitForElement(
        () => document.querySelector<HTMLButtonElement>('button[aria-label="Stop generation"]'),
        "Unable to find the empty running composer Stop button.",
      );
      expect(initialStopButton.disabled).toBe(false);

      useComposerDraftStore
        .getState()
        .setPrompt(THREAD_REF, "Queue this without interrupting the active turn");

      const queueButton = await waitForElement(
        () => document.querySelector<HTMLButtonElement>('button[aria-label="Queue message"]'),
        "Unable to find the running composer Send button.",
      );
      expect(queueButton.disabled).toBe(false);
      expect(
        document.querySelector<HTMLButtonElement>('button[aria-label="Stop generation"]'),
      ).toBeNull();

      queueButton.click();

      await vi.waitFor(
        () => {
          expect(document.querySelector('[data-cafe-followup-queue="true"]')).not.toBeNull();
          expect(useComposerDraftStore.getState().draftsByThreadKey[THREAD_KEY]?.prompt ?? "").toBe(
            "",
          );
          const queuedGuardButton = document.querySelector<HTMLButtonElement>(
            'button[aria-label="Queue message"]',
          );
          expect(queuedGuardButton).not.toBeNull();
          expect(queuedGuardButton?.disabled).toBe(true);
          expect(
            document.querySelector<HTMLButtonElement>('button[aria-label="Stop generation"]'),
          ).toBeNull();
        },
        { timeout: 8_000, interval: 16 },
      );

      // Exercise the control again during the double-click guard. A rapid
      // second activation must remain harmless instead of landing on Stop.
      document.querySelector<HTMLButtonElement>('button[aria-label="Queue message"]')?.click();
      await waitForLayout();
      expect(
        wsRequests.some(
          (request) =>
            request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
            request.type === "thread.turn.interrupt",
        ),
      ).toBe(false);

      await waitForElement(
        () => document.querySelector<HTMLButtonElement>('button[aria-label="Stop generation"]'),
        "Stop did not return after the post-send double-click guard elapsed.",
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("blocks pending and failed uploads, then sends the retried document without text", async (context) => {
    let releaseFailure: (() => void) | undefined;
    const failureGate = new Promise<void>((resolve) => {
      releaseFailure = resolve;
    });
    type UploadPromise = ReturnType<
      typeof import("../attachments/fileAttachments").uploadFileAttachment
    >;
    type UploadOperation = { original: UploadPromise; joined: UploadPromise };
    const uploads: UploadOperation[] = [];
    const handlerCompletions: Promise<unknown>[] = [];
    let selectedFile: File | undefined;
    let retired = false;
    let observerInstalled = false;
    let handlerInstalled = false;
    let resolveRetry!: (operation: UploadOperation) => void;
    let retireRetry!: (failure: Error) => void;
    const retryAdmission = new Promise<UploadOperation>((resolve, reject) => {
      resolveRetry = resolve;
      retireRetry = reject;
    });
    // Early body failure may retire before the admission is awaited. Observe
    // that private waiter without changing its rejection for the real await.
    void retryAdmission.catch(() => undefined);
    const joinOriginalOperations = async () => {
      let uploadIndex = 0;
      let handlerIndex = 0;
      while (uploadIndex < uploads.length || handlerIndex < handlerCompletions.length) {
        const uploadEnd = uploads.length;
        const handlerEnd = handlerCompletions.length;
        await Promise.allSettled([
          ...uploads.slice(uploadIndex, uploadEnd).map((operation) => operation.original),
          ...handlerCompletions.slice(handlerIndex, handlerEnd),
        ]);
        uploadIndex = uploadEnd;
        handlerIndex = handlerEnd;
      }
    };
    const owner = createChatViewCallerOwner(context, mountChatView, {
      label: "document-upload-retry",
      beforeDrain: () => {
        retired = true;
        // This gate is resolved even before the first handler arrives. A late
        // admitted original request must never strand retirement behind it.
        releaseFailure?.();
        // Only the private admission waiter is retired; native uploads keep
        // their original signals, results, errors and sixty-second transport.
        retireRetry(new Error("The exact upload admission waiter was retired."));
      },
      afterUnmount: async () => {
        // Keep observing through exact native input/mount disposal and late
        // helper admission. These are original client promises, including body
        // read/cancel/decode, not MSW handler-return or request:end receipts.
        await joinOriginalOperations();
        if (observerInstalled) {
          if (attachmentUploadObservation.capture !== capture)
            throw new Error("The exact attachment upload observer was replaced.");
          attachmentUploadObservation.capture = undefined;
          observerInstalled = false;
        }
        if (handlerInstalled) worker.resetHandlers();
        if (attachmentUploadObservation.hasFailure) {
          const failure = attachmentUploadObservation.failure;
          attachmentUploadObservation.failure = undefined;
          attachmentUploadObservation.hasFailure = false;
          throw failure;
        }
      },
    });
    const capture: NonNullable<typeof attachmentUploadObservation.capture> = (input, original) => {
      if (
        input.environmentId !== LOCAL_ENVIRONMENT_ID ||
        input.targetThreadId !== THREAD_ID ||
        selectedFile === undefined ||
        input.file !== selectedFile
      )
        return;
      // Register the actual Promise synchronously before returning it to the
      // composer. The caller owns that original directly, never its own body or
      // cleanup. A late retired admission is still retained for final joining.
      const operation = { original, joined: original };
      uploads.push(operation);
      if (!retired && !context.signal.aborted)
        operation.joined = owner.own("upload", () => original);
      void operation.joined.catch(() => undefined);
      owner.mark("request");
      void original.then(
        () => owner.mark("receipt"),
        () => owner.mark("receipt"),
      );
      if (uploads.length === 2) resolveRetry(operation);
      if (retired) releaseFailure?.();
    };
    const contents = "<html>source only</html>";
    const attachment = {
      type: "file" as const,
      id: "retry-upload-copy",
      name: "source.html",
      mimeType: "text/html",
      sizeBytes: contents.length,
    };
    let attempts = 0;
    const draft = () => useComposerDraftStore.getState().getComposerDraft(THREAD_REF);
    const turnRequests = () =>
      wsRequests.filter(
        (request) => request.type === "thread.turn.start" || request.type === "thread.turn.steer",
      );
    await owner.run(async () => {
      owner.assertActive();
      if (
        attachmentUploadObservation.capture !== undefined ||
        attachmentUploadObservation.hasFailure
      )
        throw new Error("A previous attachment upload observer remains owned.");
      attachmentUploadObservation.capture = capture;
      observerInstalled = true;
      worker.use(
        http.post("*/api/attachments", () => {
          const response = (async () => {
            attempts += 1;
            if (attempts === 1) {
              await failureGate;
              return HttpResponse.json({}, { status: 500 });
            }
            return HttpResponse.json(attachment);
          })();
          handlerCompletions.push(response);
          return response;
        }),
      );
      handlerInstalled = true;
      await owner.mount({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-upload-retry" as MessageId,
          targetText: "upload retry target",
        }),
        resolveRpc: (body) =>
          body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand
            ? { sequence: chatViewFixture.fixture.snapshot.snapshotSequence + 1 }
            : undefined,
      });
      const input = await owner.own("attachments", () =>
        waitForElement(
          () =>
            document.querySelector<HTMLInputElement>(
              '[data-chat-composer-form="true"] input[type="file"]',
            ),
          "Attachment input was not available.",
        ),
      );
      owner.assertActive();
      const transfer = new DataTransfer();
      transfer.items.add(new File([contents], attachment.name, { type: attachment.mimeType }));
      input.files = transfer.files;
      selectedFile = input.files[0];
      input.dispatchEvent(new Event("change", { bubbles: true }));
      useComposerDraftStore.getState().setPrompt(THREAD_REF, "Read the attached source");
      await owner.own("upload", () =>
        vi.waitFor(() => {
          expect(attempts).toBe(1);
          expect(draft()?.files[0]?.status).toBe("uploading");
        }),
      );
      const form = document.querySelector<HTMLFormElement>('[data-chat-composer-form="true"]')!;
      owner.assertActive();
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await owner.own("layout", () => waitForLayout());
      expect(turnRequests()).toHaveLength(0);
      releaseFailure!();
      await owner.own("upload", () =>
        vi.waitFor(() => {
          expect(draft()?.files[0]?.status).toBe("failed");
          expect(document.body.textContent).toContain("Upload failed.");
        }),
      );
      owner.assertActive();
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await owner.own("layout", () => waitForLayout());
      expect(turnRequests()).toHaveLength(0);
      owner.assertActive();
      // Keep the typed prompt for both blocked submissions, then send only the file.
      useComposerDraftStore.getState().setPrompt(THREAD_REF, "");
      buttonWithText("Retry upload")!.click();
      const retry = await owner.own("request", () => retryAdmission);
      // The original short state poll is meaningful after the exact existing
      // retry helper finishes native fetch/body/decode. Waiting for that real
      // operation does not manufacture a ready receipt or change its deadline.
      await retry.joined;
      owner.assertActive();
      await owner.own("receipt", () =>
        vi.waitFor(() => {
          expect(draft()?.files[0]?.status).toBe("ready");
          expect(attempts).toBe(2);
        }),
      );
      await owner.own("send-target", () =>
        vi.waitFor(() =>
          expect(form.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(
            false,
          ),
        ),
      );
      owner.assertActive();
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await owner.own("receipt", () =>
        vi.waitFor(() => {
          expect(turnRequests()).toHaveLength(1);
          expect(turnRequests()[0]).toMatchObject({
            message: { text: "", attachments: [attachment] },
          });
          const pill = document.querySelector(
            '[data-message-role="user"] [data-file-attachment="true"]',
          );
          expect(pill?.textContent).toContain(attachment.name);
          expect(
            pill?.closest("[data-message-id]")?.querySelector("[data-user-message-body]"),
          ).toBeNull();
        }),
      );
    });
  });

  it("uploads a document and saves or cancels queue edits without losing the prior draft", async () => {
    const activeTurnId = "turn-document-queue-edit" as TurnId;
    const baseSnapshot = createSnapshotForTargetUser({
      targetMessageId: "msg-user-document-queue-edit" as MessageId,
      targetText: "document queue edit target",
      sessionStatus: "running",
    });
    const runningSnapshot: OrchestrationReadModel = {
      ...baseSnapshot,
      threads: baseSnapshot.threads.map((thread) =>
        Object.assign({}, thread, {
          latestTurn: {
            turnId: activeTurnId,
            state: "running" as const,
            requestedAt: isoAt(1000),
            startedAt: isoAt(1001),
            completedAt: null,
            assistantMessageId: null,
          },
          session: {
            ...thread.session!,
            activeTurnId,
            status: "running" as const,
            updatedAt: isoAt(1001),
          },
          updatedAt: isoAt(1001),
        }),
      ),
    };
    const contents = "\\section{Queued document}";
    const attachment = {
      type: "file" as const,
      id: "uploaded-queued-document",
      name: "report.tex",
      mimeType: "text/plain",
      sizeBytes: new TextEncoder().encode(contents).length,
    };
    const uploads: { threadId: string | null; name: string | null; text: string }[] = [];
    worker.use(
      http.post("*/api/attachments", async ({ request }) => {
        uploads.push({
          threadId: request.headers.get("x-cafe-thread-id"),
          name: request.headers.get("x-cafe-attachment-name"),
          text: await request.text(),
        });
        return HttpResponse.json(attachment);
      }),
    );
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: runningSnapshot,
      configureFixture: (testFixture) => {
        testFixture.serverConfig = {
          ...testFixture.serverConfig,
          providers: testFixture.serverConfig.providers.map((provider) => ({
            ...provider,
            runtimeCapabilities: { liveSteer: "supported", threadGoals: "unsupported" },
          })),
        };
      },
    });
    const draft = () => useComposerDraftStore.getState().getComposerDraft(THREAD_REF);
    const persisted = () => createFollowUpQueuePersistence().load(LOCAL_ENVIRONMENT_ID);

    try {
      const input = await waitForElement(
        () =>
          document.querySelector<HTMLInputElement>(
            '[data-chat-composer-form="true"] input[type="file"]',
          ),
        "Attachment input was not available.",
      );
      expect(input.accept).toBe("");
      const transfer = new DataTransfer();
      transfer.items.add(new File([contents], attachment.name, { type: attachment.mimeType }));
      input.files = transfer.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
      await vi.waitFor(() => {
        expect(draft()?.files).toHaveLength(1);
        expect(draft()?.files[0]?.status).toBe("ready");
        expect(document.querySelector('[data-file-attachment="true"]')?.textContent).toContain(
          attachment.name,
        );
      });
      expect(uploads).toEqual([{ threadId: THREAD_ID, name: attachment.name, text: contents }]);
      useComposerDraftStore.getState().setPrompt(THREAD_REF, "Original queued instruction");
      const queueButton = await waitForElement(
        () => document.querySelector<HTMLButtonElement>('button[aria-label="Queue message"]'),
        "Queue action was not available.",
      );
      await vi.waitFor(() => expect(queueButton.disabled).toBe(false));
      queueButton.click();
      await vi.waitFor(() => {
        expect(draft()?.prompt ?? "").toBe("");
        expect(editButton()).not.toBeNull();
      });
      const original = persisted();
      expect(original.ok).toBe(true);
      if (!original.ok) throw new Error("Queued fixture was not saved.");
      const queuedId = original.value.pending[0]!.id;
      expect(original.value.pending[0]?.files).toEqual([attachment]);
      expect(
        document.querySelector('[data-cafe-followup-queue="true"] [data-file-attachment="true"]')
          ?.textContent,
      ).toContain(attachment.name);

      useComposerDraftStore.getState().setPrompt(THREAD_REF, "Keep my independent draft");
      editButton()!.click();
      await vi.waitFor(() => {
        expect(buttonWithText("Save to queue")).toBeDefined();
        expect(draft()?.prompt).toBe("Original queued instruction");
      });
      useComposerDraftStore.getState().setPrompt(THREAD_REF, "Discard this edit");
      buttonWithText("Cancel editing")!.click();
      await vi.waitFor(() => expect(draft()?.prompt).toBe("Keep my independent draft"));
      const afterCancel = persisted();
      expect(afterCancel.ok && afterCancel.value.pending[0]?.promptText).toBe(
        "Original queued instruction",
      );

      editButton()!.click();
      await vi.waitFor(() => expect(draft()?.prompt).toBe("Original queued instruction"));
      useComposerDraftStore.getState().setPrompt(THREAD_REF, "Saved queued revision");
      await vi.waitFor(() => expect(buttonWithText("Save to queue")?.disabled).toBe(false));
      buttonWithText("Save to queue")!.click();
      await vi.waitFor(() => expect(draft()?.prompt).toBe("Keep my independent draft"));
      const afterSave = persisted();
      expect(afterSave.ok && afterSave.value.pending[0]).toMatchObject({
        id: queuedId,
        promptText: "Saved queued revision",
        files: [attachment],
      });
      document.querySelector<HTMLButtonElement>(".cafe-followup-steer-button")!.click();
      await vi.waitFor(() => {
        const steers = wsRequests.filter((request) => request.type === "thread.turn.steer");
        expect(steers).toHaveLength(1);
        expect(steers[0]).toMatchObject({
          commandId: queuedId,
          message: {
            messageId: queuedId,
            text: "Saved queued revision",
            attachments: [attachment],
          },
        });
      });
      expect(draft()?.prompt).toBe("Keep my independent draft");
      expect(wsRequests.some((request) => request.type === "thread.turn.interrupt")).toBe(false);
    } finally {
      worker.resetHandlers();
      await mounted.cleanup();
    }
  });

  it.each(["ready", "running"] as const)(
    "places a queued prompt after intervening replies when sent in a %s chat",
    async (sessionStatus) => {
      const queuedId = "queued-send-order";
      const precedingMessageId = MessageId.make("reply-after-queueing");
      const activeTurnId = TurnId.make("queued-send-order-turn");
      const base = createSnapshotForTargetUser({
        targetMessageId: MessageId.make("queued-send-order-original"),
        targetText: "Original prompt",
        sessionStatus: "running",
      });
      const snapshot: OrchestrationReadModel = {
        ...base,
        threads: base.threads.map((thread) => ({
          ...thread,
          messages: [
            createUserMessage({
              id: MessageId.make("queued-send-order-original"),
              text: "Original prompt",
              offsetSeconds: 0,
            }),
            createAssistantMessage({
              id: precedingMessageId,
              text: "Reply received after the follow-up was queued",
              offsetSeconds: 2,
            }),
          ],
          latestTurn: {
            turnId: activeTurnId,
            state: "running" as const,
            requestedAt: NOW_ISO,
            startedAt: NOW_ISO,
            completedAt: null,
            assistantMessageId: null,
          },
          session: { ...thread.session!, activeTurnId },
        })),
      };
      const persistence = createFollowUpQueuePersistence();
      expect(
        (
          await persistence.save(LOCAL_ENVIRONMENT_ID, [
            {
              id: queuedId,
              environmentId: LOCAL_ENVIRONMENT_ID,
              threadId: THREAD_ID,
              promptText: "Send this after the reply",
              images: [],
              files: [],
              provider: ProviderDriverKind.make("codex"),
              model: "gpt-5",
              promptEffort: null,
              modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5"),
              runtimeMode: "full-access",
              interactionMode: "default",
              queuedAt: isoAt(1),
              blockedReason: null,
            },
          ])
        ).ok,
      ).toBe(true);
      const beforeSend = Date.now();
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot,
        configureFixture: (testFixture) => {
          testFixture.serverConfig = {
            ...testFixture.serverConfig,
            providers: testFixture.serverConfig.providers.map((provider) => ({
              ...provider,
              runtimeCapabilities: { liveSteer: "supported", threadGoals: "unsupported" },
            })),
          };
        },
        resolveRpc: (body) =>
          body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand ? { sequence: 3 } : undefined,
      });
      try {
        await expect.element(page.getByText("1 message queued", { exact: true })).toBeVisible();
        if (sessionStatus === "running") {
          await page.getByRole("button", { name: "Send", exact: true }).click();
        } else {
          // Complete the original turn after the view has loaded, as happens
          // when a waiting follow-up becomes eligible for automatic delivery.
          const current = chatViewFixture.fixture.snapshot.threads[0]!;
          const thread = {
            ...current,
            latestTurn: {
              ...current.latestTurn!,
              state: "completed" as const,
              completedAt: isoAt(3),
            },
            session: { ...current.session!, status: "ready" as const, activeTurnId: null },
          };
          chatViewFixture.fixture.snapshot = {
            ...chatViewFixture.fixture.snapshot,
            snapshotSequence: 2,
            threads: [thread],
          };
          rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
            kind: "snapshot",
            snapshot: { snapshotSequence: 2, thread },
          });
        }
        const commandType = sessionStatus === "running" ? "thread.turn.steer" : "thread.turn.start";
        await vi.waitFor(() =>
          expect(wsRequests.filter((request) => request.type === commandType)).toHaveLength(1),
        );
        const command = wsRequests.find((request) => request.type === commandType)!;
        expect(command.message).toMatchObject({
          messageId: queuedId,
          text: "Send this after the reply",
        });
        const sentAt = Date.parse(command.createdAt as string);
        expect(sentAt).toBeGreaterThanOrEqual(beforeSend);
        expect(sentAt).toBeLessThanOrEqual(Date.now());
        await vi.waitFor(() => {
          const preceding = document.querySelector(`[data-message-id="${precedingMessageId}"]`);
          const sent = document.querySelector(`[data-message-id="${queuedId}"]`);
          expect(preceding).not.toBeNull();
          expect(sent).not.toBeNull();
          expect(preceding!.compareDocumentPosition(sent!) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
            Node.DOCUMENT_POSITION_FOLLOWING,
          );
        });
        expect(wsRequests.some((request) => request.type === "thread.turn.interrupt")).toBe(false);
        await vi.waitFor(() =>
          expect(persistence.load(LOCAL_ENVIRONMENT_ID)).toEqual({
            ok: true,
            value: { pending: [], claimed: [] },
          }),
        );
      } finally {
        await mounted.cleanup();
      }
    },
  );

  it("restores an uncertain queued dispatch as manual-only and removes its exact claim", async () => {
    const persistence = createFollowUpQueuePersistence();
    const queuedId = "queued-uncertain-browser-fixture";
    const queued = {
      id: queuedId,
      environmentId: LOCAL_ENVIRONMENT_ID,
      threadId: THREAD_ID,
      promptText: "Do not resend this uncertain instruction",
      images: [],
      files: [
        {
          type: "file" as const,
          id: "uncertain-file",
          name: "notes.pdf",
          mimeType: "application/pdf",
          sizeBytes: 123,
        },
      ],
      provider: ProviderDriverKind.make("codex"),
      model: "gpt-5.4",
      promptEffort: null,
      modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4"),
      runtimeMode: "full-access" as const,
      interactionMode: "default" as const,
      queuedAt: isoAt(1000),
      blockedReason: null,
    };
    expect((await persistence.save(LOCAL_ENVIRONMENT_ID, [queued])).ok).toBe(true);
    expect(
      persistence.claim(
        {
          environmentId: LOCAL_ENVIRONMENT_ID,
          threadId: THREAD_ID,
          itemId: queuedId,
          commandId: CommandId.make(queuedId),
          messageId: MessageId.make(queuedId),
        },
        queued,
      ).ok,
    ).toBe(true);
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-uncertain-queue" as MessageId,
        targetText: "uncertain queued dispatch target",
        sessionStatus: "ready",
      }),
    });
    try {
      const shelf = await waitForElement(
        () => document.querySelector('[data-cafe-followup-queue="true"]'),
        "Uncertain queue row was not restored.",
      );
      expect(shelf.textContent).toContain("may already have been delivered");
      expect(shelf.textContent).toContain("notes.pdf");
      expect(queuedSendButtons()[0]?.disabled).toBe(true);
      expect(editButton()).toBeNull();
      queuedSendButtons()[0]!.click();
      // Cover the periodic queue watchdog as well as initial render and
      // direct activation. A saved claim is never an auto-send candidate.
      await new Promise((resolve) => window.setTimeout(resolve, 1_100));
      expect(
        wsRequests.some(
          (request) => request.type === "thread.turn.start" || request.type === "thread.turn.steer",
        ),
      ).toBe(false);
      document
        .querySelector<HTMLButtonElement>('button[aria-label="Remove queued message"]')!
        .click();
      await vi.waitFor(() =>
        expect(document.querySelector('[data-cafe-followup-queue="true"]')).toBeNull(),
      );
      expect(createFollowUpQueuePersistence().load(LOCAL_ENVIRONMENT_ID)).toEqual({
        ok: true,
        value: { pending: [], claimed: [] },
      });
    } finally {
      await mounted.cleanup();
    }
  });

  function secretQuestionSnapshot(
    kind: "inline" | "native",
    provider: "codex" | "claudeAgent" | "gemini" = "codex",
    options?: { readonly multiSelect?: boolean },
  ) {
    const base = createSnapshotForTargetUser({
      targetMessageId: MessageId.make("question-secret-source"),
      targetText: "Existing conversation",
      provider,
      sessionStatus: kind === "native" ? "running" : "ready",
      history: "essential",
    });
    return {
      ...base,
      threads: base.threads.map((thread) => ({
        ...thread,
        activities: [
          ...thread.activities,
          {
            id: EventId.make(
              kind === "inline"
                ? "codex-async-questions:" + "d".repeat(64)
                : "secret-native-question",
            ),
            createdAt: NOW_ISO,
            tone: "info" as const,
            kind: kind === "inline" ? "provider.async-questions" : "user-input.requested",
            summary: "Question",
            turnId: thread.latestTurn?.turnId ?? null,
            payload:
              kind === "inline"
                ? {
                    itemId: "secret-inline-item",
                    questions: [{ title: "Use [sec:EXAMPLE] for this question?", options: [] }],
                  }
                : {
                    requestId: "secret-native-question",
                    isBlocking: true,
                    questions: [
                      {
                        id: "credential",
                        header: "Access",
                        question: "Provide a credential",
                        options: [
                          {
                            label: "Use another method",
                            description: "Choose a different access method",
                          },
                        ],
                        multiSelect: options?.multiSelect ?? false,
                      },
                    ],
                  },
          },
        ],
      })),
    } satisfies OrchestrationReadModel;
  }

  it.for([
    ["inline", "supported", "codex"],
    ["inline", "unsupported", "codex"],
    ["inline", "incomplete", "codex"],
    ["native", "supported", "codex"],
    ["native", "unsupported", "codex"],
    ["native", "incomplete", "codex"],
    ["native", "supported", "claudeAgent"],
    ["native", "supported", "gemini"],
    ["native", "unsupported", "gemini"],
  ] as const)(
    "uses Cafe Secrets safely for %s questions (%s, %s)",
    async ([kind, mode, provider], context) => {
      const reference = "[CAFE_SECRET_0123456789abcdef0123456789abcdef]";
      const raw = "[sec:synthetic-question-browser" + (mode === "incomplete" ? "" : "]");
      let restore: (() => void) | undefined;
      let completion: Promise<unknown> | undefined;
      const capture = (operation: Promise<unknown>) => {
        completion = operation;
        void owner.own("ack", () => operation).catch(() => undefined);
      };
      const owner = createChatViewCallerOwner(context, mountChatView, {
        label: "cafe-secret-preparation",
        afterUnmount: async () => {
          try {
            await completion;
          } finally {
            if (cafeSecretQuestionObservation.capture === capture)
              cafeSecretQuestionObservation.capture = undefined;
            restore?.();
            resetCafeSecretsCapabilityCacheForTests();
          }
        },
      });
      await owner.run(async () => {
        const snapshot = secretQuestionSnapshot(kind, provider);
        await owner.mount({
          viewport: DEFAULT_VIEWPORT,
          snapshot,
          ...(provider === "gemini"
            ? {
                configureFixture: (testFixture) => {
                  testFixture.serverConfig = {
                    ...testFixture.serverConfig,
                    providers: [
                      ...testFixture.serverConfig.providers,
                      {
                        driver: ProviderDriverKind.make("gemini"),
                        instanceId: ProviderInstanceId.make("gemini"),
                        enabled: true,
                        installed: true,
                        version: "1.5.28",
                        status: "ready",
                        auth: { status: "authenticated" },
                        checkedAt: NOW_ISO,
                        models: [
                          {
                            slug: "gemini-4-neon",
                            name: "Gemini 4 Neon",
                            isCustom: false,
                            capabilities: createModelCapabilities({
                              inputModalities: ["text"],
                              optionDescriptors: [],
                            }),
                          },
                        ],
                        slashCommands: [],
                        skills: [],
                        runtimeCapabilities: {
                          liveSteer: "supported",
                          threadGoals: "unsupported",
                          cafeSecrets: mode !== "unsupported",
                        },
                      },
                    ],
                  };
                },
              }
            : {}),
          resolveRpc: (body) =>
            body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand
              ? { sequence: snapshot.snapshotSequence + 1 }
              : undefined,
        });
        const api = readEnvironmentApi(LOCAL_ENVIRONMENT_ID)!;
        resetCafeSecretsCapabilityCacheForTests();
        const capability = vi
          .spyOn(api.threadSecrets!, "capabilities")
          .mockResolvedValue({ supported: mode !== "unsupported" });
        const prepare = vi
          .spyOn(api.threadSecrets!, "prepare")
          .mockImplementation(async (input) => ({
            text: input.text.replace("[sec:synthetic-question-browser]", reference),
          }));
        const list = vi.spyOn(api.threadSecrets!, "list").mockResolvedValue({ secrets: [] });
        restore = () => {
          capability.mockRestore();
          prepare.mockRestore();
          list.mockRestore();
        };
        cafeSecretQuestionObservation.capture = capture;
        useComposerDraftStore.getState().setPrompt(THREAD_REF, "Keep the independent main draft");
        if (kind === "inline")
          await owner.own("input", () => page.getByText("1 question from Codex").click());
        const editor =
          kind === "inline"
            ? page.getByRole("textbox", { name: "Your answer" })
            : page.getByTestId("composer-editor");
        await owner.own("input", () => editor.fill(raw));
        expect(
          [...editor.element().querySelectorAll('[spellcheck="false"]')]
            .map((node) => node.textContent)
            .join(""),
        ).toContain(raw);
        await owner.own("input", () =>
          kind === "inline"
            ? page.getByRole("button", { name: "Send answer", exact: true }).click()
            : page.getByRole("button", { name: /^Submit(?: answers)?$/ }).click(),
        );
        const commandType = kind === "inline" ? "thread.turn.start" : "thread.user-input.respond";
        if (mode === "supported") {
          await owner.own("request", () =>
            expect
              .poll(() => wsRequests.filter((request) => request.type === commandType).length)
              .toBe(1),
          );
          const command = wsRequests.find((request) => request.type === commandType)!;
          if (kind === "inline") {
            expect(command.message).toMatchObject({
              text: "> Use \\[sec:EXAMPLE] for this question?\n\n" + reference,
            });
            await owner.own("receipt", () =>
              expect
                .poll(
                  () =>
                    wsRequests.filter(
                      (request) => request.type === "thread.async-questions.resolve",
                    ).length,
                )
                .toBe(1),
            );
          } else expect(command).toMatchObject({ answers: { credential: reference } });
          expect(prepare).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ threadId: THREAD_ID, text: raw }),
          );
        } else {
          await owner.own("controls", () =>
            expect
              .poll(
                () =>
                  page
                    .getByTestId(
                      kind === "inline"
                        ? "question-cafe-secret-error"
                        : "composer-cafe-secret-error",
                    )
                    .element().textContent,
              )
              .toContain(
                mode === "unsupported"
                  ? "Cafe Secrets are not supported"
                  : "Finish the Cafe Secret",
              ),
          );
          expect(prepare).not.toHaveBeenCalled();
          expect(
            wsRequests.some(
              (request) =>
                request.type === commandType || request.type === "thread.async-questions.resolve",
            ),
          ).toBe(false);
          await owner.own("value", () => expect.element(editor).toHaveTextContent(raw));
        }
        expect(JSON.stringify(wsRequests)).not.toContain("synthetic-question-browser");
        expect(JSON.stringify({ ...localStorage })).not.toContain("synthetic-question-browser");
        expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt).toBe(
          "Keep the independent main draft",
        );
      });
    },
  );

  it("highlights custom answer Cafe Secret errors in-composer for Gemini multi-select questions", async (context) => {
    const raw = "[sec:incomplete-gemini-multiselect";
    let restore: (() => void) | undefined;
    const owner = createChatViewCallerOwner(context, mountChatView, {
      label: "cafe-secret-preparation",
      afterUnmount: () => {
        restore?.();
        resetCafeSecretsCapabilityCacheForTests();
      },
    });
    await owner.run(async () => {
      const snapshot = secretQuestionSnapshot("native", "gemini", { multiSelect: true });
      await owner.mount({
        viewport: DEFAULT_VIEWPORT,
        snapshot,
        configureFixture: (testFixture) => {
          testFixture.serverConfig = {
            ...testFixture.serverConfig,
            providers: [
              ...testFixture.serverConfig.providers,
              {
                driver: ProviderDriverKind.make("gemini"),
                instanceId: ProviderInstanceId.make("gemini"),
                enabled: true,
                installed: true,
                version: "1.5.28",
                status: "ready",
                auth: { status: "authenticated" },
                checkedAt: NOW_ISO,
                models: [
                  {
                    slug: "gemini-4-neon",
                    name: "Gemini 4 Neon",
                    isCustom: false,
                    capabilities: createModelCapabilities({
                      inputModalities: ["text"],
                      optionDescriptors: [],
                    }),
                  },
                ],
                slashCommands: [],
                skills: [],
                runtimeCapabilities: {
                  liveSteer: "supported",
                  threadGoals: "unsupported",
                  cafeSecrets: true,
                },
              },
            ],
          };
        },
      });
      const api = readEnvironmentApi(LOCAL_ENVIRONMENT_ID)!;
      resetCafeSecretsCapabilityCacheForTests();
      const capability = vi
        .spyOn(api.threadSecrets!, "capabilities")
        .mockResolvedValue({ supported: true });
      const prepare = vi.spyOn(api.threadSecrets!, "prepare");
      const list = vi.spyOn(api.threadSecrets!, "list").mockResolvedValue({ secrets: [] });
      restore = () => {
        capability.mockRestore();
        prepare.mockRestore();
        list.mockRestore();
      };

      const editor = page.getByTestId("composer-editor");
      await owner.own("input", () => editor.fill(raw));
      await owner.own("input", () =>
        page.getByRole("button", { name: /^Submit(?: answers)?$/ }).click(),
      );
      await owner.own("controls", () =>
        expect
          .poll(() => page.getByTestId("composer-cafe-secret-error").element().textContent)
          .toContain("Finish the Cafe Secret"),
      );
      expect(prepare).not.toHaveBeenCalled();
      expect(wsRequests.some((request) => request.type === "thread.user-input.respond")).toBe(
        false,
      );
    });
  });

  it.for(["connection", "main draft"] as const)(
    "fences held question secret preparation after changing %s",
    async (change, context) => {
      const raw = "[sec:synthetic-held-question]";
      const reference = "[CAFE_SECRET_0123456789abcdef0123456789abcdef]";
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entered!: () => void;
      const preparationEntered = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let retired = false;
      let completion: Promise<unknown> | undefined;
      let restore: (() => void) | undefined;
      const capture = (operation: Promise<unknown>) => {
        completion = operation;
        if (!retired) void owner.own("ack", () => operation).catch(() => undefined);
      };
      const owner = createChatViewCallerOwner(context, mountChatView, {
        label: "cafe-secret-preparation",
        beforeDrain: () => {
          retired = true;
          release();
        },
        afterUnmount: async () => {
          try {
            await completion;
          } finally {
            if (cafeSecretQuestionObservation.capture === capture)
              cafeSecretQuestionObservation.capture = undefined;
            restore?.();
            __resetEnvironmentApiOverridesForTests();
            resetCafeSecretsCapabilityCacheForTests();
          }
        },
      });
      await owner.run(async () => {
        const snapshot = secretQuestionSnapshot("inline");
        await owner.mount({
          viewport: DEFAULT_VIEWPORT,
          snapshot,
          resolveRpc: (body) =>
            body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand
              ? { sequence: snapshot.snapshotSequence + 1 }
              : undefined,
        });
        const api = readEnvironmentApi(LOCAL_ENVIRONMENT_ID)!;
        resetCafeSecretsCapabilityCacheForTests();
        const capability = vi
          .spyOn(api.threadSecrets!, "capabilities")
          .mockResolvedValue({ supported: true });
        const prepare = vi.spyOn(api.threadSecrets!, "prepare").mockImplementation(async () => {
          entered();
          await gate;
          return { text: reference };
        });
        const list = vi.spyOn(api.threadSecrets!, "list").mockResolvedValue({ secrets: [] });
        restore = () => {
          capability.mockRestore();
          prepare.mockRestore();
          list.mockRestore();
        };
        cafeSecretQuestionObservation.capture = capture;
        useComposerDraftStore.getState().setPrompt(THREAD_REF, "Initial main draft");
        await owner.own("input", () => page.getByText("1 question from Codex").click());
        const editor = page.getByRole("textbox", { name: "Your answer" });
        await owner.own("input", () => editor.fill(raw));
        await owner.own("input", () =>
          page.getByRole("button", { name: "Send answer", exact: true }).click(),
        );
        await owner.own("request", () => preparationEntered);
        expect(wsRequests.some((request) => request.type === "thread.turn.start")).toBe(false);
        if (change === "connection")
          __setEnvironmentApiOverrideForTests(LOCAL_ENVIRONMENT_ID, { ...api });
        else useComposerDraftStore.getState().setPrompt(THREAD_REF, "New independent main draft");
        release();
        await owner.own("ack", () => completion!);
        if (change === "connection") {
          expect(
            wsRequests.some(
              (request) =>
                request.type === "thread.turn.start" ||
                request.type === "thread.async-questions.resolve",
            ),
          ).toBe(false);
          await owner.own("value", () => expect.element(editor).toHaveTextContent(raw));
        } else {
          await owner.own("receipt", () =>
            expect
              .poll(
                () =>
                  wsRequests.filter((request) => request.type === "thread.async-questions.resolve")
                    .length,
              )
              .toBe(1),
          );
          expect(wsRequests.filter((request) => request.type === "thread.turn.start")).toHaveLength(
            1,
          );
        }
        expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt).toBe(
          change === "connection" ? "Initial main draft" : "New independent main draft",
        );
        expect(JSON.stringify(wsRequests)).not.toContain("synthetic-held-question");
        expect(JSON.stringify({ ...localStorage })).not.toContain("synthetic-held-question");
      });
    },
  );

  it("retains the last accepted inline answer when an oversized edit is refused", async (context) => {
    const owner = createChatViewCallerOwner(context, mountChatView, {
      label: "cafe-secret-preparation",
    });
    await owner.run(async () => {
      const snapshot = secretQuestionSnapshot("inline");
      await owner.mount({
        viewport: DEFAULT_VIEWPORT,
        snapshot,
        resolveRpc: (body) =>
          body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand
            ? { sequence: snapshot.snapshotSequence + 1 }
            : undefined,
      });
      await owner.own("input", () => page.getByText("1 question from Codex").click());
      const editor = page.getByRole("textbox", { name: "Your answer" });
      await owner.own("input", () => editor.fill("Retain this answer"));
      await owner.own("input", () => editor.fill("x".repeat(120_001)));
      await owner.own("value", () =>
        expect.poll(() => editor.element().textContent === "Retain this answer").toBe(true),
      );
      await owner.own("input", () =>
        page.getByRole("button", { name: "Send answer", exact: true }).click(),
      );
      await owner.own("receipt", () =>
        expect
          .poll(() => wsRequests.find((request) => request.type === "thread.turn.start")?.message)
          .toMatchObject({
            text: "> Use \\[sec:EXAMPLE] for this question?\n\nRetain this answer",
          }),
      );
    });
  });

  it.each(["running", "ready"] as const)(
    "immediately delivers an inline question answer in a %s chat without consuming the main draft",
    async (sessionStatus) => {
      const activeTurnId = "turn-inline-question-steer" as TurnId;
      const base = createSnapshotForTargetUser({
        targetMessageId: MessageId.make("inline-question-user"),
        targetText: "Inline question fixture",
        sessionStatus,
      });
      const activityId = EventId.make(`codex-async-questions:${"c".repeat(64)}`);
      const snapshot: OrchestrationReadModel = {
        ...base,
        threads: base.threads.map((thread) => ({
          ...thread,
          latestTurn:
            sessionStatus === "running"
              ? {
                  turnId: activeTurnId,
                  state: "running",
                  requestedAt: NOW_ISO,
                  startedAt: NOW_ISO,
                  completedAt: null,
                  assistantMessageId: null,
                }
              : null,
          session: {
            ...thread.session!,
            activeTurnId: sessionStatus === "running" ? activeTurnId : null,
            status: sessionStatus,
          },
          activities: [
            ...thread.activities,
            {
              id: activityId,
              createdAt: NOW_ISO,
              tone: "info",
              kind: "provider.async-questions",
              summary: "Codex has questions",
              turnId: activeTurnId,
              payload: {
                itemId: "inline-question-item",
                questions: [{ title: "Which route?", options: ["Suggested route"] }],
              },
            },
          ],
        })),
      };
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot,
        configureFixture: (testFixture) => {
          testFixture.serverConfig = {
            ...testFixture.serverConfig,
            providers: testFixture.serverConfig.providers.map((provider) => ({
              ...provider,
              runtimeCapabilities: { liveSteer: "supported", threadGoals: "unsupported" },
            })),
          };
        },
        resolveRpc: (body) =>
          body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand
            ? { sequence: snapshot.snapshotSequence + 1 }
            : undefined,
      });
      try {
        useComposerDraftStore.getState().setPrompt(THREAD_REF, "Keep this independent draft");
        await page.getByText("1 question from Codex").click();
        await page.getByRole("button", { name: "Suggested route" }).click();
        await page.getByRole("button", { name: "Send answer" }).click();
        const commandType = sessionStatus === "running" ? "thread.turn.steer" : "thread.turn.start";
        await vi.waitFor(() =>
          expect(wsRequests.filter((request) => request.type === commandType)).toHaveLength(1),
        );
        const answer = wsRequests.find((request) => request.type === commandType)!;
        expect(answer.message).toMatchObject({ text: "> Which route?\n\nSuggested route" });
        await vi.waitFor(() =>
          expect(
            wsRequests.find((request) => request.type === "thread.async-questions.resolve"),
          ).toMatchObject({ threadId: THREAD_ID, activityId, questionIndexes: [0] }),
        );
        expect(useComposerDraftStore.getState().draftsByThreadKey[THREAD_KEY]?.prompt).toBe(
          "Keep this independent draft",
        );
        expect(
          wsRequests.some(
            (request) =>
              request.type ===
                (sessionStatus === "running" ? "thread.turn.start" : "thread.turn.steer") ||
              request.type === "thread.turn.interrupt",
          ),
        ).toBe(false);
      } finally {
        await mounted.cleanup();
      }
    },
  );

  it("sends a second queued steer while the first accepted steer is still processing", async () => {
    const activeTurnId = "turn-consecutive-queued-steers" as TurnId;
    const baseSnapshot = createSnapshotForTargetUser({
      targetMessageId: "msg-user-consecutive-queued-steers" as MessageId,
      targetText: "consecutive queued steers target",
      sessionStatus: "running",
    });
    const runningSnapshot: OrchestrationReadModel = {
      ...baseSnapshot,
      threads: baseSnapshot.threads.map((thread) =>
        Object.assign({}, thread, {
          latestTurn: {
            turnId: activeTurnId,
            state: "running" as const,
            requestedAt: isoAt(1_000),
            startedAt: isoAt(1_001),
            completedAt: null,
            assistantMessageId: null,
          },
          session: { ...thread.session!, activeTurnId, status: "running" as const },
        }),
      ),
    };
    let releaseFirstRequest: (() => void) | undefined;
    const firstRequest = new Promise<{ sequence: number }>((resolve) => {
      releaseFirstRequest = () => resolve({ sequence: runningSnapshot.snapshotSequence + 1 });
    });
    let steerRequestCount = 0;
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: runningSnapshot,
      configureFixture: (testFixture) => {
        testFixture.serverConfig = {
          ...testFixture.serverConfig,
          providers: testFixture.serverConfig.providers.map((provider) => ({
            ...provider,
            runtimeCapabilities: { liveSteer: "supported", threadGoals: "unsupported" },
          })),
        };
      },
      resolveRpc: (body) => {
        if (body._tag !== ORCHESTRATION_WS_METHODS.dispatchCommand) return undefined;
        if (body.type === "thread.turn.steer") {
          steerRequestCount += 1;
          if (steerRequestCount === 1) return firstRequest;
        }
        return { sequence: runningSnapshot.snapshotSequence + steerRequestCount };
      },
    });
    const steerRequests = () =>
      wsRequests.filter(
        (request) =>
          request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
          request.type === "thread.turn.steer",
      );

    try {
      // Queue both rows before sending either; the second remains available
      // throughout the first command's real transport and processing phases.
      for (const text of ["first queued correction", "second queued correction"]) {
        useComposerDraftStore.getState().setPrompt(THREAD_REF, text);
        await vi.waitFor(() => {
          const button = document.querySelector<HTMLButtonElement>(
            'button[aria-label="Queue message"]',
          );
          expect(button).not.toBeNull();
          expect(button?.disabled).toBe(false);
        });
        document.querySelector<HTMLButtonElement>('button[aria-label="Queue message"]')!.click();
        await vi.waitFor(() =>
          expect(useComposerDraftStore.getState().draftsByThreadKey[THREAD_KEY]?.prompt ?? "").toBe(
            "",
          ),
        );
      }
      await vi.waitFor(() => expect(queuedSendButtons()).toHaveLength(2));
      queuedSendButtons()[0]!.click();
      await vi.waitFor(() => expect(steerRequests()).toHaveLength(1));
      await vi.waitFor(() => expect(queuedSendButtons()).toHaveLength(1));
      queuedSendButtons()[0]!.click();
      await waitForLayout();
      expect(steerRequests()).toHaveLength(1);

      releaseFirstRequest!();
      // No provider processing marker is published by this fixture. The
      // first non-cancelable steering row must not own the send lock anymore.
      await waitForLayout();
      expect(document.querySelectorAll('[data-cafe-followup-steering="true"]')).toHaveLength(1);
      const secondSendButton = queuedSendButtons()[0]!;
      secondSendButton.click();
      secondSendButton.click();
      await vi.waitFor(() => {
        expect(steerRequests()).toHaveLength(2);
        expect(document.querySelectorAll('[data-cafe-followup-steering="true"]')).toHaveLength(2);
      });
      const messages = steerRequests().map(
        (request) => request.message as { messageId: string; text: string },
      );
      expect(messages.map((message) => message.text)).toEqual([
        "first queued correction",
        "second queued correction",
      ]);
      expect(new Set(messages.map((message) => message.messageId)).size).toBe(2);
      expect(wsRequests.some((request) => request.type === "thread.turn.interrupt")).toBe(false);
    } finally {
      releaseFirstRequest?.();
      await mounted.cleanup();
    }
  });

  it("sends the selected queued Claude follow-up while an older rejected steer remains queued", async (testContext) => {
    const owner = createChatViewCallerOwner(testContext, mountChatView, {
      label: "pending-steer",
    });
    await owner.run(async () => {
      const activeTurnId = TurnId.make("claude-selected-queued-follow-up-turn");
      const rejectedMessageId = MessageId.make("claude-older-rejected-follow-up");
      const rejectedText = "REVIEW 3: Preserve this earlier instruction for the next turn.";
      const selectedText = "Answer this new question while the current work continues.";
      const base = createSnapshotForTargetUser({
        targetMessageId: MessageId.make("claude-selected-follow-up-original"),
        targetText: "Keep the primary query running",
        sessionStatus: "running",
        provider: "claudeAgent",
        history: "essential",
      });
      const snapshot: OrchestrationReadModel = {
        ...base,
        snapshotSequence: 43,
        threads: base.threads.map((thread) => ({
          ...thread,
          messages: [
            ...thread.messages,
            {
              ...createUserMessage({
                id: rejectedMessageId,
                text: rejectedText,
                offsetSeconds: 2_000,
              }),
              turnId: activeTurnId,
            },
          ],
          // Reconstruct the first row through the ordinary retained failure
          // path. A generic rejection permits a later turn, never an automatic
          // replay into this still-running Claude query.
          activities: [
            {
              id: EventId.make("claude-older-follow-up-rejection"),
              tone: "error",
              kind: "provider.turn.steer.failed",
              summary: "Provider steer queued",
              payload: {
                provider: "claudeAgent",
                messageId: rejectedMessageId,
                intentSequence: 41,
                retryableFollowUp: true,
              },
              turnId: activeTurnId,
              sequence: 42,
              createdAt: isoAt(2_001),
            },
          ],
          latestTurn: {
            turnId: activeTurnId,
            state: "running",
            requestedAt: isoAt(1_900),
            startedAt: isoAt(1_901),
            completedAt: null,
            assistantMessageId: null,
          },
          session: {
            ...thread.session!,
            status: "running",
            providerInstanceId: ProviderInstanceId.make("claudeAgent"),
            subagentRuntimeId: "c0ac4639-c95d-4589-8919-6e4a28bc5b5a",
            activeTurnId,
          },
        })),
      };
      const steers = () => wsRequests.filter((request) => request.type === "thread.turn.steer");
      const requeued = () =>
        document.querySelector('[aria-label="Follow-up requeued after provider steer rejection"]');
      await owner.mount({
        viewport: DEFAULT_VIEWPORT,
        snapshot,
        configureFixture: (fixture) => {
          configureResponseLimitFixture(fixture);
          fixture.serverConfig = {
            ...fixture.serverConfig,
            providers: fixture.serverConfig.providers.map((provider) => ({
              ...provider,
              runtimeCapabilities: { liveSteer: "supported", threadGoals: "unsupported" },
            })),
          };
        },
        resolveRpc: (body) =>
          body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand
            ? { sequence: snapshot.snapshotSequence + 1 }
            : undefined,
      });
      await owner.own("first-row", () => vi.waitFor(() => expect(requeued()).not.toBeNull()));
      expect(steers()).toHaveLength(0);

      // Queue and activate the later row through native browser input. The
      // rejected row deliberately remains first; its wait policy must not
      // turn this distinct row's enabled Send action into a silent no-op.
      await owner.own("editor", () => waitForComposerEditor());
      await owner.own("input", () => page.getByTestId("composer-editor").fill(selectedText));
      await owner.own("send", () =>
        page.getByRole("button", { name: "Queue message", exact: true }).click(),
      );
      const persistence = createFollowUpQueuePersistence();
      let selectedMessageId: string | undefined;
      await owner.own("second-row", () =>
        vi.waitFor(() => {
          expect(
            document.querySelectorAll('button[aria-label="Remove queued message"]'),
          ).toHaveLength(2);
          expect(queuedSendButtons()).toHaveLength(1);
          expect(queuedSendButtons()[0]?.disabled).toBe(false);
          const saved = persistence.load(LOCAL_ENVIRONMENT_ID);
          expect(saved.ok).toBe(true);
          if (!saved.ok) return;
          expect(saved.value.pending).toHaveLength(1);
          expect(saved.value.pending[0]?.promptText).toBe(selectedText);
          selectedMessageId = saved.value.pending[0]?.id;
        }),
      );
      expect(selectedMessageId).toBeDefined();
      expect(steers()).toHaveLength(0);
      await owner.own("steer", () =>
        page.getByRole("button", { name: "Send", exact: true }).click(),
      );
      await owner.own("request", () => vi.waitFor(() => expect(steers()).toHaveLength(1)));
      expect(steers()[0]).toMatchObject({
        threadId: THREAD_ID,
        message: { messageId: selectedMessageId, role: "user", text: selectedText },
      });
      await owner.own("receipt", () =>
        vi.waitFor(() => {
          expect(queuedSendButtons()).toHaveLength(0);
          expect(
            document.querySelectorAll('button[aria-label="Remove queued message"]'),
          ).toHaveLength(1);
          expect(requeued()).not.toBeNull();
          expect(
            document.querySelector('[data-cafe-followup-queue="true"]')?.textContent,
          ).toContain(rejectedText);
          expect(persistence.load(LOCAL_ENVIRONMENT_ID)).toEqual({
            ok: true,
            value: { pending: [], claimed: [] },
          });
        }),
      );
      expect(
        selectThreadByRef(useStore.getState(), THREAD_REF)?.messages.find(
          (message) => message.id === rejectedMessageId,
        ),
      ).toMatchObject({ id: rejectedMessageId, text: rejectedText, turnId: activeTurnId });
      expect(steers()).toHaveLength(1);
      expect(
        wsRequests.some(
          (request) =>
            request.type === "thread.turn.start" || request.type === "thread.turn.interrupt",
        ),
      ).toBe(false);
    });
  });

  it("keeps a steer pending when another message starts processing on the same turn", async (testContext) => {
    let releaseSteerReceipt: (() => void) | undefined;
    let steerReceiptReleased = false;
    const owner = createChatViewCallerOwner(testContext, mountChatView, {
      label: "pending-steer",
      beforeDrain: () => {
        releaseSteerReceipt?.();
      },
    });
    await owner.run(async () => {
      const activeTurnId = "turn-correlated-steer-processing" as TurnId;
      const baseSnapshot = createSnapshotForTargetUser({
        targetMessageId: "msg-user-correlated-steer-processing" as MessageId,
        targetText: "correlated steer processing target",
        sessionStatus: "running",
      });
      const runningSnapshot: OrchestrationReadModel = {
        ...baseSnapshot,
        threads: baseSnapshot.threads.map((thread) =>
          Object.assign({}, thread, {
            latestTurn: {
              turnId: activeTurnId,
              state: "running" as const,
              requestedAt: isoAt(1_000),
              startedAt: isoAt(1_001),
              completedAt: null,
              assistantMessageId: null,
            },
            session: {
              ...thread.session!,
              status: "running" as const,
              activeTurnId,
              updatedAt: isoAt(1_001),
            },
            updatedAt: isoAt(1_001),
          }),
        ),
      };
      const steerReceipt = new Promise<{ sequence: number }>((resolve) => {
        releaseSteerReceipt = () => {
          if (steerReceiptReleased) return;
          steerReceiptReleased = true;
          resolve({ sequence: runningSnapshot.snapshotSequence + 1 });
        };
      });
      await owner.mount({
        viewport: DEFAULT_VIEWPORT,
        snapshot: runningSnapshot,
        configureFixture: (testFixture) => {
          testFixture.serverConfig = {
            ...testFixture.serverConfig,
            providers: testFixture.serverConfig.providers.map((provider) => ({
              ...provider,
              runtimeCapabilities: {
                liveSteer: "supported" as const,
                threadGoals: "unsupported" as const,
              },
            })),
          };
        },
        resolveRpc: (body) => {
          if (
            body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
            body.type === "thread.turn.steer"
          ) {
            return steerReceipt;
          }
          return undefined;
        },
      });

      useComposerDraftStore
        .getState()
        .setPrompt(THREAD_REF, "Keep this steer pending until its own marker arrives");

      const queueButton = await owner.own("controls", () =>
        waitForElement(
          () => document.querySelector<HTMLButtonElement>('button[aria-label="Queue message"]'),
          "Unable to find the running composer Send button.",
        ),
      );
      owner.assertActive();
      queueButton.click();
      owner.mark("send");

      const steerButton = await owner.own("steer", () =>
        waitForElement(
          () =>
            document.querySelector<HTMLButtonElement>(
              '[data-cafe-followup-queue="true"] .cafe-followup-steer-button',
            ),
          "Unable to find the queued follow-up Send action.",
        ),
      );
      owner.assertActive();
      steerButton.click();
      owner.mark("steer");

      let dispatchedMessageId: MessageId | null = null;
      await owner.own("request", () =>
        vi.waitFor(
          () => {
            const request = wsRequests.find(
              (candidate) =>
                candidate._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                candidate.type === "thread.turn.steer",
            ) as
              | {
                  readonly type: "thread.turn.steer";
                  readonly message: { readonly messageId: MessageId };
                }
              | undefined;
            dispatchedMessageId = request?.message.messageId ?? null;
            expect(dispatchedMessageId).not.toBeNull();
            expect(
              document.querySelector('[aria-label="Follow-up steering into active turn"]'),
            ).not.toBeNull();
          },
          { timeout: 8_000, interval: 16 },
        ),
      );

      const emitSteeringActivity = (
        eventId: string,
        kind: string,
        payload: Record<string, unknown>,
        turnId: TurnId = activeTurnId,
      ) => {
        owner.assertActive();
        const currentThread = chatViewFixture.fixture.snapshot.threads[0]!;
        const snapshotSequence =
          Math.max(
            chatViewFixture.fixture.snapshot.snapshotSequence,
            runningSnapshot.snapshotSequence + 1,
          ) + 1;
        const nextThread: OrchestrationReadModel["threads"][number] = {
          ...currentThread,
          activities: [
            ...currentThread.activities,
            {
              id: EventId.make(eventId),
              tone: "info",
              kind,
              summary: "Reasoning update",
              payload,
              turnId,
              sequence: snapshotSequence,
              createdAt: new Date(Date.now() + snapshotSequence * 1_000).toISOString(),
            },
          ],
          updatedAt: new Date(Date.now() + snapshotSequence * 1_000).toISOString(),
        };
        chatViewFixture.fixture.snapshot = {
          ...chatViewFixture.fixture.snapshot,
          snapshotSequence,
          threads: [nextThread],
        };
        rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
          kind: "snapshot",
          snapshot: {
            snapshotSequence,
            thread: nextThread,
          },
        });
        owner.mark("snapshot");
      };

      const deliveryBadge = () => document.querySelector<HTMLElement>("[data-steering-status]");
      expect(deliveryBadge()?.dataset.steeringStatus).toBe("sending");
      emitSteeringActivity("exact-delivery-attempt", "provider.turn.steer.delivery-attempted", {
        provider: "codex",
        messageId: dispatchedMessageId!,
        intentSequence: runningSnapshot.snapshotSequence + 1,
        detail: "private native metadata must not enter the public row",
      });
      await owner.own("receipt", () =>
        vi.waitFor(() => expect(document.body.textContent).toContain("Steer delivery attempted")),
      );
      expect(document.body.textContent).not.toContain("private native metadata");
      emitSteeringActivity(
        "child-compaction-start",
        "tool.started",
        {
          itemType: "context_compaction",
          itemId: "child-compact",
        },
        TurnId.make("unrelated-child-turn"),
      );
      await owner.own("layout", () => waitForLayout());
      expect(deliveryBadge()?.dataset.steeringStatus).toBe("sending");
      emitSteeringActivity("exact-compaction-start", "tool.started", {
        itemType: "context_compaction",
        itemId: "exact-compact",
      });
      await owner.own("canonical", () =>
        vi.waitFor(() =>
          expect(deliveryBadge()?.dataset.steeringStatus).toBe("waiting-for-compaction"),
        ),
      );
      expect(deliveryBadge()?.textContent).toBe("Waiting for compaction");
      expect(document.querySelectorAll('[data-cafe-followup-steering="true"]')).toHaveLength(1);
      const terminalSequence = chatViewFixture.fixture.snapshot.snapshotSequence + 1;
      const terminalThread = {
        ...chatViewFixture.fixture.snapshot.threads[0]!,
        latestTurn: {
          ...chatViewFixture.fixture.snapshot.threads[0]!.latestTurn!,
          state: "completed" as const,
          completedAt: new Date().toISOString(),
        },
      };
      chatViewFixture.fixture.snapshot = {
        ...chatViewFixture.fixture.snapshot,
        snapshotSequence: terminalSequence,
        threads: [terminalThread],
      };
      rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
        kind: "snapshot",
        snapshot: { snapshotSequence: terminalSequence, thread: terminalThread },
      });
      await owner.own("layout", () => waitForLayout());
      expect(deliveryBadge()?.dataset.steeringStatus).toBe("waiting-for-compaction");
      expect(document.querySelectorAll('[data-cafe-followup-steering="true"]')).toHaveLength(1);
      emitSteeringActivity("exact-compaction-end", "tool.completed", {
        itemType: "context_compaction",
        itemId: "exact-compact",
        status: "completed",
      });
      await owner.own("canonical", () =>
        vi.waitFor(() => expect(deliveryBadge()?.dataset.steeringStatus).toBe("sending")),
      );
      releaseSteerReceipt!();
      owner.mark("ack");
      await owner.own("layout", () => waitForLayout());
      expect(deliveryBadge()?.dataset.steeringStatus).toBe("sending");
      const acceptancePayload = {
        provider: "codex",
        acceptedTurnId: activeTurnId,
        intentSequence: runningSnapshot.snapshotSequence + 1,
        clientCorrelationId: "browser-steer-correlation",
      };
      emitSteeringActivity("sibling-accepted", "provider.turn.steer.accepted", {
        ...acceptancePayload,
        messageId: "sibling-message",
      });
      await owner.own("layout", () => waitForLayout());
      expect(deliveryBadge()?.dataset.steeringStatus).toBe("sending");
      emitSteeringActivity("exact-accepted", "provider.turn.steer.accepted", {
        ...acceptancePayload,
        messageId: dispatchedMessageId!,
      });
      await owner.own("receipt", () =>
        vi.waitFor(() => expect(deliveryBadge()?.dataset.steeringStatus).toBe("received")),
      );
      expect(deliveryBadge()?.textContent).toBe("Accepted");
      expect(document.body.textContent).toContain("Steer accepted");
      emitSteeringActivity("accepted-compaction-start", "tool.started", {
        itemType: "context_compaction",
        itemId: "accepted-compact",
      });
      await owner.own("canonical", () =>
        vi.waitFor(() =>
          expect(deliveryBadge()?.dataset.steeringStatus).toBe("waiting-for-compaction"),
        ),
      );
      emitSteeringActivity("accepted-compaction-end", "tool.completed", {
        itemType: "context_compaction",
        itemId: "accepted-compact",
        status: "completed",
      });
      await owner.own("canonical", () =>
        vi.waitFor(() => expect(deliveryBadge()?.dataset.steeringStatus).toBe("received")),
      );
      const waitMessage =
        "Codex accepted turn/steer; it is queued until the active turn finishes current child-process work (4 live descendant processes).";
      emitSteeringActivity("sibling-waiting", "runtime.warning", {
        message: waitMessage,
        detail: { clientCorrelationId: "sibling-correlation" },
      });
      await owner.own("layout", () => waitForLayout());
      expect(deliveryBadge()?.dataset.steeringStatus).toBe("received");
      for (const delay of [15, 60, 120]) {
        emitSteeringActivity(`exact-waiting-${delay}`, "runtime.warning", {
          message: waitMessage,
          detail: {
            clientCorrelationId: "browser-steer-correlation",
            elapsedDelay: `${delay} seconds`,
          },
        });
        await owner.own("receipt", () =>
          vi.waitFor(() => expect(deliveryBadge()?.dataset.steeringStatus).toBe("waiting")),
        );
        expect(document.querySelectorAll('[data-cafe-followup-steering="true"]')).toHaveLength(1);
        expect(document.body.textContent).not.toContain(waitMessage);
        expect(document.body.textContent).toContain("Steer accepted");
      }
      const emitProcessingActivity = (
        messageId: MessageId,
        eventId: string,
        correlationLocation: "payload" | "usage",
      ) =>
        emitSteeringActivity(eventId, "task.progress", {
          taskId: `codex-turn-steer-processing:${activeTurnId}`,
          detail: "Codex app-server began processing turn/steer.",
          ...(correlationLocation === "payload" ? { messageId } : { usage: { messageId } }),
        });

      emitProcessingActivity(
        "different-steer-message" as MessageId,
        "activity-other-steer-processing",
        "usage",
      );
      await owner.own("layout", () => waitForLayout());
      expect(deliveryBadge()?.dataset.steeringStatus).toBe("waiting");
      expect(
        document.querySelector('[aria-label="Follow-up steering into active turn"]'),
      ).not.toBeNull();

      emitProcessingActivity(
        dispatchedMessageId!,
        "activity-correlated-steer-processing",
        "payload",
      );
      await owner.own("processing", () =>
        vi.waitFor(
          () => {
            expect(
              document.querySelector('[aria-label="Follow-up steering into active turn"]'),
            ).toBeNull();
          },
          { timeout: 8_000, interval: 16 },
        ),
      );
      expect(document.body.textContent).not.toContain(
        "Codex app-server began processing turn/steer.",
      );
      expect(
        wsRequests.filter(
          (request) =>
            request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
            request.type === "thread.turn.steer",
        ),
      ).toHaveLength(1);
    });
  });

  it("settles exact Claude input after live consumption and a late new-turn admission", async (testContext) => {
    // Retain completion before any native input/RPC admission. A timeout may
    // retire this owner before request2 enters, so a late callback must see an
    // already-released gate rather than install an unowned pending ACK.
    let releaseSecondAck!: () => void;
    const secondAckCompletion = new Promise<void>((resolve) => {
      releaseSecondAck = () => resolve();
    });
    const owner = createChatViewCallerOwner(testContext, mountChatView, {
      label: "pending-steer",
      beforeDrain: releaseSecondAck,
    });
    await owner.run(async () => {
      const activeTurnId = TurnId.make("claude-consumed-follow-up-turn");
      const instanceId = ProviderInstanceId.make("claudeAgent");
      const runtimeId = "c7cb1b13-6a31-4669-82e4-8306a09364bb";
      const base = createSnapshotForTargetUser({
        targetMessageId: MessageId.make("claude-consumed-follow-up-original"),
        targetText: "Keep the primary query running",
        sessionStatus: "running",
        provider: "claudeAgent",
        history: "essential",
      });
      const snapshot: OrchestrationReadModel = {
        ...base,
        threads: base.threads.map((thread) => ({
          ...thread,
          latestTurn: {
            turnId: activeTurnId,
            state: "running",
            requestedAt: isoAt(1_000),
            startedAt: isoAt(1_001),
            completedAt: null,
            assistantMessageId: null,
          },
          session: {
            ...thread.session!,
            status: "running",
            providerInstanceId: instanceId,
            subagentRuntimeId: runtimeId,
            activeTurnId,
          },
        })),
      };
      const intentByMessageId = new Map<string, number>();
      const outgoingTexts: string[] = [];
      let nextIntent = snapshot.snapshotSequence + 1;
      await owner.mount({
        viewport: DEFAULT_VIEWPORT,
        snapshot,
        configureFixture: (fixture) => {
          configureResponseLimitFixture(fixture);
          fixture.serverConfig = {
            ...fixture.serverConfig,
            providers: fixture.serverConfig.providers.map((provider) => ({
              ...provider,
              runtimeCapabilities: { liveSteer: "supported", threadGoals: "unsupported" },
            })),
          };
        },
        resolveRpc: (body) => {
          if (body._tag !== ORCHESTRATION_WS_METHODS.dispatchCommand) return undefined;
          if (body.type !== "thread.turn.steer") return { sequence: nextIntent };
          const message = body.message as { readonly messageId: MessageId; readonly text: string };
          const sequence = nextIntent++;
          intentByMessageId.set(message.messageId, sequence);
          outgoingTexts.push(message.text);
          if (intentByMessageId.size === 2) {
            // The entry above supplies the actual command sequence. The
            // preowned gate controls only completion; releasing it cannot
            // invent request entry or a generation before the native RPC.
            return secondAckCompletion.then(() => ({ sequence }));
          }
          return { sequence };
        },
      });

      const prompts = ["First Claude follow-up", "Second Claude follow-up"];
      for (const [index, prompt] of prompts.entries()) {
        owner.assertActive();
        useComposerDraftStore.getState().setPrompt(THREAD_REF, prompt);
        await owner.own("controls", () =>
          vi.waitFor(() => {
            expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt).toBe(
              prompt,
            );
            expect(
              document.querySelector<HTMLElement>('[data-testid="composer-editor"]')?.textContent,
            ).toBe(prompt);
            expect(
              document.querySelector<HTMLButtonElement>('button[aria-label="Queue message"]')
                ?.disabled,
            ).toBe(false);
          }),
        );
        await owner.own("send", () =>
          page.getByRole("button", { name: "Queue message", exact: true }).click(),
        );
        await owner.own("controls", () =>
          vi.waitFor(() => expect(queuedSendButtons()).toHaveLength(1)),
        );
        await owner.own("steer", () =>
          page.getByRole("button", { name: "Send", exact: true }).click(),
        );
        await owner.own("request", () =>
          vi.waitFor(() => {
            expect(intentByMessageId.size).toBe(index + 1);
            expect(outgoingTexts).toEqual(prompts.slice(0, index + 1));
          }),
        );
        await owner.own("ack", () => vi.waitFor(() => expect(queuedSendButtons()).toHaveLength(0)));
      }
      const receipts = [...intentByMessageId];
      expect(receipts).toHaveLength(2);
      const [firstMessageId, firstIntent] = receipts[0]!;
      const [secondMessageId, secondIntent] = receipts[1]!;
      const steeringRows = () => [
        ...document.querySelectorAll<HTMLElement>('[data-cafe-followup-steering="true"]'),
      ];
      await owner.own("canonical", () => vi.waitFor(() => expect(steeringRows()).toHaveLength(2)));

      const emitProcessing = (
        id: string,
        changes: Record<string, unknown> = {},
        taskId = `claude-turn-steer-processing:${"a".repeat(64)}`,
        processingTurnId = activeTurnId,
      ) => {
        owner.assertActive();
        const current = chatViewFixture.fixture.snapshot;
        const currentThread = current.threads[0]!;
        const snapshotSequence = Math.max(current.snapshotSequence, nextIntent) + 1;
        const nextThread = {
          ...currentThread,
          activities: [
            ...currentThread.activities,
            {
              id: EventId.make(id),
              tone: "info" as const,
              kind: "task.progress",
              summary: "Reasoning update",
              turnId: processingTurnId,
              sequence: snapshotSequence,
              createdAt: new Date().toISOString(),
              payload: {
                taskId,
                visibility: "ambient",
                nativeWorkRuntimeId: runtimeId,
                detail: "Claude began processing the submitted follow-up.",
                usage: {
                  provider: "claudeAgent",
                  messageId: firstMessageId,
                  intentSequence: firstIntent,
                  providerInstanceId: instanceId,
                  subagentRuntimeId: runtimeId,
                  ...changes,
                },
              },
            },
          ],
        };
        chatViewFixture.fixture.snapshot = { ...current, snapshotSequence, threads: [nextThread] };
        rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
          kind: "snapshot",
          snapshot: { snapshotSequence, thread: nextThread },
        });
      };
      const rejected: ReadonlyArray<{
        readonly id: string;
        readonly changes: Record<string, unknown>;
        readonly taskId?: string;
      }> = [
        { id: "claude-generic-progress", changes: {}, taskId: "ordinary-background-task" },
        { id: "claude-stale-attempt", changes: { intentSequence: firstIntent - 1 } },
        { id: "claude-foreign-runtime", changes: { subagentRuntimeId: "foreign-runtime" } },
        { id: "claude-unrelated-message", changes: { messageId: "unrelated-message" } },
      ];
      for (const observation of rejected) {
        emitProcessing(observation.id, observation.changes, observation.taskId);
        await owner.own("layout", () => waitForLayout());
        expect(steeringRows()).toHaveLength(2);
      }

      expect(document.querySelector("[data-steer-receipt]")).toBeNull();
      // The exact native lifecycle receipt, not assistant text or root
      // completion, retires this row while background work remains active.
      emitProcessing("claude-first-consumed");
      await owner.own("processing", () =>
        vi.waitFor(() => {
          expect(steeringRows()).toHaveLength(1);
          expect(steeringRows()[0]?.textContent).toContain("Second Claude follow-up");
          const confirmed = document.querySelectorAll('[data-steer-receipt="picked-up"]');
          expect(confirmed).toHaveLength(1);
          expect(confirmed[0]?.textContent).toContain("Picked up by Claude");
          expect(confirmed[0]?.textContent).toContain("Turn at");
        }),
      );
      expect(selectThreadByRef(useStore.getState(), THREAD_REF)?.session?.status).toBe("running");
      expect(
        selectThreadByRef(useStore.getState(), THREAD_REF)?.latestTurn?.completedAt,
      ).toBeNull();
      const beforeCompletion = chatViewFixture.fixture.snapshot;
      const completedThread = {
        ...beforeCompletion.threads[0]!,
        latestTurn: {
          ...beforeCompletion.threads[0]!.latestTurn!,
          state: "completed" as const,
          completedAt: new Date().toISOString(),
        },
        session: {
          ...beforeCompletion.threads[0]!.session!,
          status: "ready" as const,
          activeTurnId: null,
        },
      };
      const completedSequence = beforeCompletion.snapshotSequence + 1;
      chatViewFixture.fixture.snapshot = {
        ...beforeCompletion,
        snapshotSequence: completedSequence,
        threads: [completedThread],
      };
      rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
        kind: "snapshot",
        snapshot: { snapshotSequence: completedSequence, thread: completedThread },
      });
      await owner.own("snapshot", () =>
        vi.waitFor(() => {
          expect(selectThreadByRef(useStore.getState(), THREAD_REF)?.session?.status).toBe("ready");
          expect(steeringRows()).toHaveLength(1);
        }),
      );
      const nextTurnId = TurnId.make("claude-late-follow-up-new-turn");
      const startedAt = new Date().toISOString();
      const nextThread = {
        ...completedThread,
        latestTurn: {
          turnId: nextTurnId,
          state: "running" as const,
          requestedAt: startedAt,
          startedAt,
          completedAt: null,
          assistantMessageId: null,
        },
        session: {
          ...completedThread.session,
          status: "running" as const,
          activeTurnId: nextTurnId,
        },
      };
      const startedSequence = completedSequence + 1;
      chatViewFixture.fixture.snapshot = {
        ...chatViewFixture.fixture.snapshot,
        snapshotSequence: startedSequence,
        threads: [nextThread],
      };
      rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
        kind: "snapshot",
        snapshot: { snapshotSequence: startedSequence, thread: nextThread },
      });
      await owner.own("snapshot", () =>
        vi.waitFor(() => {
          expect(selectThreadByRef(useStore.getState(), THREAD_REF)?.session?.activeTurnId).toBe(
            nextTurnId,
          );
          expect(steeringRows()).toHaveLength(1);
        }),
      );
      // A new root and an ordinary old-style receipt cannot rebind the old
      // pending turn. Only explicit native consumption of this exact admitted
      // start may do so, and even that cannot bypass the held command ACK.
      emitProcessing(
        "claude-second-unmapped-new-turn",
        { messageId: secondMessageId, intentSequence: secondIntent },
        `claude-turn-steer-processing:${"b".repeat(64)}`,
        nextTurnId,
      );
      await owner.own("layout", () => waitForLayout());
      expect(steeringRows()).toHaveLength(1);
      emitProcessing(
        "claude-second-consumed-new-turn",
        {
          messageId: secondMessageId,
          intentSequence: secondIntent,
          deliveryKind: "turn-start",
        },
        `claude-turn-steer-processing:${"c".repeat(64)}`,
        nextTurnId,
      );
      await owner.own("layout", () => waitForLayout());
      expect(steeringRows()).toHaveLength(1);
      releaseSecondAck();
      await owner.own("processing", () =>
        vi.waitFor(() => {
          expect(steeringRows()).toHaveLength(0);
          const confirmed = document.querySelectorAll('[data-steer-receipt="picked-up"]');
          expect(confirmed).toHaveLength(2);
          expect(confirmed[1]?.textContent).toContain("New turn at");
        }),
      );
      expect(wsRequests.filter((request) => request.type === "thread.turn.steer")).toHaveLength(2);
      expect(
        wsRequests.some(
          (request) =>
            request.type === "thread.turn.start" || request.type === "thread.turn.interrupt",
        ),
      ).toBe(false);
    });
  });

  it("clears the stopped Claude steer after a new turn begins without resending it", async (testContext) => {
    const owner = createChatViewCallerOwner(testContext, mountChatView, { label: "pending-steer" });
    await owner.run(async () => {
      const stoppedTurnId = TurnId.make("claude-stopped-steer-original-turn");
      const newTurnId = TurnId.make("claude-stopped-steer-new-turn");
      const steerText = "Keep this stopped steering message in history";
      const nextText = "Start this new Claude response";
      const base = createSnapshotForTargetUser({
        targetMessageId: MessageId.make("claude-stopped-steer-original-message"),
        targetText: "Original Claude work",
        sessionStatus: "running",
        provider: "claudeAgent",
        history: "essential",
      });
      const original = base.threads[0]!;
      let thread: OrchestrationReadModel["threads"][number] = {
        ...original,
        latestTurn: {
          turnId: stoppedTurnId,
          state: "running",
          requestedAt: isoAt(1_000),
          startedAt: isoAt(1_001),
          completedAt: null,
          assistantMessageId: null,
        },
        session: {
          ...original.session!,
          activeTurnId: stoppedTurnId,
          subagentRuntimeId: SUBAGENT_RUNTIME_ID,
        },
      };
      let sequence = base.snapshotSequence;
      const earlierStopIntent = ++sequence;
      let admittedSteer: { messageId: MessageId; createdAt: string } | undefined;
      let acceptedStop: { requestedAt: string; interruptIntentSequence: number } | undefined;
      await owner.mount({
        viewport: DEFAULT_VIEWPORT,
        snapshot: { ...base, snapshotSequence: sequence, threads: [thread] },
        configureFixture: (fixture) => {
          configureResponseLimitFixture(fixture);
          fixture.serverConfig = {
            ...fixture.serverConfig,
            providers: fixture.serverConfig.providers.map((provider) => ({
              ...provider,
              runtimeCapabilities: { liveSteer: "supported", threadGoals: "unsupported" },
            })),
          };
        },
        resolveRpc: (body) => {
          if (body._tag !== ORCHESTRATION_WS_METHODS.dispatchCommand) return undefined;
          const receipt = { sequence: ++sequence };
          if (body.type === "thread.turn.steer") {
            const { messageId } = body.message as { messageId: MessageId };
            admittedSteer = { messageId, createdAt: String(body.createdAt) };
          }
          if (body.type === "thread.turn.interrupt") {
            acceptedStop = {
              requestedAt: String(body.createdAt),
              interruptIntentSequence: receipt.sequence,
            };
          }
          return receipt;
        },
      });
      const publishThread = () => {
        owner.assertActive();
        const snapshotSequence = ++sequence;
        chatViewFixture.fixture.snapshot = { ...base, snapshotSequence, threads: [thread] };
        rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
          kind: "snapshot",
          snapshot: { snapshotSequence, thread },
        });
      };
      const steeringRows = () => document.querySelectorAll('[data-cafe-followup-steering="true"]');

      useComposerDraftStore.getState().setPrompt(THREAD_REF, steerText);
      await owner.own("send", () =>
        page.getByRole("button", { name: "Queue message", exact: true }).click(),
      );
      await owner.own("steer", () =>
        page.getByRole("button", { name: "Send", exact: true }).click(),
      );
      await owner.own("receipt", () =>
        vi.waitFor(() => {
          expect(admittedSteer).toBeDefined();
          expect(steeringRows()).toHaveLength(1);
          expect(queuedSendButtons()).toHaveLength(0);
        }),
      );
      await owner.own("controls", () =>
        page.getByRole("button", { name: "Stop generation", exact: true }).click(),
      );
      await owner.own("request", () => vi.waitFor(() => expect(acceptedStop).toBeDefined()));
      expect(wsRequests.find((request) => request.type === "thread.turn.interrupt")?.turnId).toBe(
        stoppedTurnId,
      );

      const stopActivity = (
        id: string,
        turnId: TurnId,
        kind: "provider.turn.interrupt.completed" | "provider.turn.interrupt.failed",
        interruptIntentSequence = acceptedStop!.interruptIntentSequence,
      ) => ({
        id: EventId.make(id),
        kind,
        tone: "info" as const,
        summary: "Provider stop result",
        turnId,
        createdAt: new Date().toISOString(),
        sequence: ++sequence,
        payload: { requestedAt: acceptedStop!.requestedAt, interruptIntentSequence },
      });
      const stoppedAt = new Date().toISOString();
      const steeredMessage = {
        ...createUserMessage({ id: admittedSteer!.messageId, text: steerText, offsetSeconds: 0 }),
        turnId: stoppedTurnId,
        createdAt: admittedSteer!.createdAt,
        updatedAt: admittedSteer!.createdAt,
      };
      // These activities arrive after the click, but none resolves this attempt.
      // Even an older Stop on the right turn can publish its outcome late.
      thread = {
        ...thread,
        latestTurn: { ...thread.latestTurn!, state: "interrupted", completedAt: stoppedAt },
        session: { ...thread.session!, status: "ready", activeTurnId: null },
        messages: [...thread.messages, steeredMessage],
        activities: [
          ...thread.activities,
          stopActivity("claude-stop-failed", stoppedTurnId, "provider.turn.interrupt.failed"),
          stopActivity("claude-stop-other-turn", newTurnId, "provider.turn.interrupt.completed"),
          stopActivity(
            "claude-stop-earlier-intent",
            stoppedTurnId,
            "provider.turn.interrupt.completed",
            earlierStopIntent,
          ),
        ],
      };
      publishThread();
      await owner.own("controls", () =>
        expect
          .element(page.getByRole("button", { name: "Send message", exact: true }))
          .toBeVisible(),
      );
      expect(steeringRows()).toHaveLength(1);
      expect(wsRequests.filter((request) => request.type === "thread.turn.start")).toHaveLength(0);

      useComposerDraftStore.getState().setPrompt(THREAD_REF, nextText);
      await owner.own("send", () =>
        page.getByRole("button", { name: "Send message", exact: true }).click(),
      );
      const sentTurns = () => wsRequests.filter((request) => request.type === "thread.turn.start");
      await owner.own("request", () => vi.waitFor(() => expect(sentTurns()).toHaveLength(1)));
      expect(sentTurns()[0]?.message).toMatchObject({ text: nextText });
      const startedAt = new Date().toISOString();
      thread = {
        ...thread,
        latestTurn: {
          turnId: newTurnId,
          state: "running",
          requestedAt: startedAt,
          startedAt,
          completedAt: null,
          assistantMessageId: null,
        },
        session: { ...thread.session!, status: "running", activeTurnId: newTurnId },
      };
      publishThread();
      await owner.own("snapshot", () =>
        vi.waitFor(() =>
          expect(selectThreadByRef(useStore.getState(), THREAD_REF)?.session?.activeTurnId).toBe(
            newTurnId,
          ),
        ),
      );
      expect(steeringRows()).toHaveLength(1);

      // The old Stop receipt can reach the pane after the new root is active.
      thread = {
        ...thread,
        activities: [
          ...thread.activities,
          stopActivity("claude-stop-confirmed", stoppedTurnId, "provider.turn.interrupt.completed"),
        ],
      };
      publishThread();
      await owner.own("processing", () => vi.waitFor(() => expect(steeringRows()).toHaveLength(0)));
      await owner.own("canonical", () =>
        expect.element(page.getByText(steerText, { exact: true })).toBeVisible(),
      );
      expect(wsRequests.filter((request) => request.type === "thread.turn.steer")).toHaveLength(1);
      expect(wsRequests.filter((request) => request.type === "thread.turn.interrupt")).toHaveLength(
        1,
      );
      expect(sentTurns()).toHaveLength(1);
    });
  });

  it("retains a direct steer after the exact-command reconnect window exhausts without replay", async (testContext) => {
    let restoreDispatch: (() => void) | undefined;
    const owner = createChatViewCallerOwner(testContext, mountChatView, {
      label: "reconnect-exhaustion",
      afterUnmount: () => {
        restoreDispatch?.();
      },
    });
    await owner.run(async () => {
      const activeTurnId = TurnId.make("turn-direct-unknown");
      const baseSnapshot = createSnapshotForTargetUser({
        targetMessageId: MessageId.make("direct-unknown-original"),
        targetText: "Original running work",
        sessionStatus: "running",
      });
      const snapshot: OrchestrationReadModel = {
        ...baseSnapshot,
        threads: baseSnapshot.threads.map((thread) => ({
          ...thread,
          latestTurn: {
            turnId: activeTurnId,
            state: "running" as const,
            requestedAt: isoAt(1_000),
            startedAt: isoAt(1_001),
            completedAt: null,
            assistantMessageId: null,
          },
          session: {
            ...thread.session!,
            status: "running" as const,
            activeTurnId,
            updatedAt: isoAt(1_001),
          },
          updatedAt: isoAt(1_001),
        })),
      };
      const text = "Preserve the exact indeterminate direct steer";
      await owner.mount({
        viewport: DEFAULT_VIEWPORT,
        snapshot,
        configureFixture: (next) => {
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
              runtimeCapabilities: { liveSteer: "supported", threadGoals: "unsupported" },
            })),
          };
        },
      });
      const api = readEnvironmentApi(LOCAL_ENVIRONMENT_ID)!;
      const originalDispatch = api.orchestration.dispatchCommand;
      // This API boundary models only the final rejection after wsRpcClient's
      // unchanged 90.75-second exact-command retry window. The separate RPC
      // tests qualify that real bounded window; no production delays change.
      const dispatchSpy = vi
        .spyOn(api.orchestration, "dispatchCommand")
        .mockImplementation(async (command) => {
          if (command.type === "thread.turn.steer") throw new Error("SocketCloseError: 1006");
          return originalDispatch(command);
        });
      // The original API remains installed until this exact mount/native drain
      // finishes. A late old handler must not observe a restored replacement.
      restoreDispatch = () => {
        dispatchSpy.mockRestore();
      };
      __setEnvironmentApiOverrideForTests(LOCAL_ENVIRONMENT_ID, api);
      useComposerDraftStore.getState().setPrompt(THREAD_REF, text);
      await owner.own("editor", () => page.getByTestId("composer-editor").click());
      await owner.own("input", () => userEvent.keyboard("{Control>}{Enter}{/Control}"));
      await owner.own("request", () =>
        vi.waitFor(() => {
          expect(
            dispatchSpy.mock.calls.filter(([command]) => command.type === "thread.turn.steer"),
          ).toHaveLength(1);
          expect(
            document.querySelector<HTMLElement>("[data-steering-status]")?.dataset.steeringStatus,
          ).toBe("sending");
          expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt ?? "").toBe(
            "",
          );
        }),
      );
      const command = dispatchSpy.mock.calls
        .map(([value]) => value)
        .find((value) => value.type === "thread.turn.steer")!;
      if (command.type !== "thread.turn.steer") throw new Error("Expected the exact steer command");
      expect(command.message.text).toBe(text);
      expect(
        [...document.querySelectorAll<HTMLElement>('[data-message-role="user"]')].filter((node) =>
          node.textContent?.includes(text),
        ),
      ).toHaveLength(1);
      expect(document.querySelector('button[aria-label="Retry delivery"]')).toBeNull();
      expect(document.body.textContent).not.toContain("Failed to steer turn.");
      await owner.own("layout", () => waitForLayout());
      expect(
        dispatchSpy.mock.calls.filter(([value]) => value.type === "thread.turn.steer"),
      ).toHaveLength(1);
      const emit = (kind: string, payload: Record<string, unknown>) => {
        owner.assertActive();
        const current = chatViewFixture.fixture.snapshot.threads[0]!;
        const sequence = chatViewFixture.fixture.snapshot.snapshotSequence + 1;
        const thread = {
          ...current,
          activities: [
            ...current.activities,
            {
              id: EventId.make(`direct-unknown-${sequence}`),
              kind,
              tone: "info" as const,
              summary: "Steer observation",
              payload,
              turnId: activeTurnId,
              sequence,
              createdAt: new Date().toISOString(),
            },
          ],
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
        owner.mark("snapshot");
      };
      emit("provider.turn.steer.accepted", {
        provider: "codex",
        messageId: command.message.messageId,
        acceptedTurnId: activeTurnId,
      });
      await owner.own("receipt", () =>
        vi.waitFor(() =>
          expect(
            document.querySelector<HTMLElement>("[data-steering-status]")?.dataset.steeringStatus,
          ).toBe("received"),
        ),
      );
      emit("task.progress", {
        taskId: `codex-turn-steer-processing:${activeTurnId}`,
        messageId: command.message.messageId,
        detail: "Codex app-server began processing turn/steer.",
      });
      await owner.own("processing", () =>
        vi.waitFor(() =>
          expect(document.querySelector('[data-cafe-followup-steering="true"]')).toBeNull(),
        ),
      );
      expect(
        dispatchSpy.mock.calls.filter(([value]) => value.type === "thread.turn.steer"),
      ).toHaveLength(1);
    });
  });

  it.each(["unchanged", "newer-edited"] as const)(
    "consumes only the admitted direct draft after processing precedes final transport exhaustion (%s)",
    async (draftState) => {
      const activeTurnId = TurnId.make(`turn-processed-before-unknown-${draftState}`);
      const baseSnapshot = createSnapshotForTargetUser({
        targetMessageId: MessageId.make(`processed-before-unknown-original-${draftState}`),
        targetText: "Original running work",
        sessionStatus: "running",
      });
      const snapshot: OrchestrationReadModel = {
        ...baseSnapshot,
        threads: baseSnapshot.threads.map((thread) => ({
          ...thread,
          latestTurn: {
            turnId: activeTurnId,
            state: "running" as const,
            requestedAt: isoAt(1_000),
            startedAt: isoAt(1_001),
            completedAt: null,
            assistantMessageId: null,
          },
          session: {
            ...thread.session!,
            status: "running" as const,
            activeTurnId,
            updatedAt: isoAt(1_001),
          },
          updatedAt: isoAt(1_001),
        })),
      };
      const text = "Already processed exact direct steer";
      const newerDraft = "Keep this separately edited draft";
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot,
        configureFixture: (next) => {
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
              runtimeCapabilities: { liveSteer: "supported", threadGoals: "unsupported" },
            })),
          };
        },
      });
      const api = readEnvironmentApi(LOCAL_ENVIRONMENT_ID)!;
      const originalDispatch = api.orchestration.dispatchCommand;
      let rejectSteerReceipt: ((error: Error) => void) | undefined;
      // Hold only the API boundary's final response. The real exact-command
      // reconnect window remains separately qualified and unchanged.
      const dispatchSpy = vi
        .spyOn(api.orchestration, "dispatchCommand")
        .mockImplementation(async (command) => {
          if (command.type === "thread.turn.steer") {
            return new Promise<{ sequence: number }>((_resolve, reject) => {
              rejectSteerReceipt = reject;
            });
          }
          return originalDispatch(command);
        });
      __setEnvironmentApiOverrideForTests(LOCAL_ENVIRONMENT_ID, api);
      try {
        useComposerDraftStore.getState().setPrompt(THREAD_REF, text);
        await page.getByTestId("composer-editor").click();
        await userEvent.keyboard("{Control>}{Enter}{/Control}");
        await vi.waitFor(() => {
          expect(
            dispatchSpy.mock.calls.filter(([command]) => command.type === "thread.turn.steer"),
          ).toHaveLength(1);
          expect(
            document.querySelector<HTMLElement>("[data-steering-status]")?.dataset.steeringStatus,
          ).toBe("sending");
          expect(rejectSteerReceipt).toBeDefined();
        });
        const command = dispatchSpy.mock.calls
          .map(([value]) => value)
          .find((value) => value.type === "thread.turn.steer")!;
        if (command.type !== "thread.turn.steer")
          throw new Error("Expected the exact steer command");
        expect(command.message.text).toBe(text);
        const emitProcessing = (messageId: MessageId) => {
          const current = chatViewFixture.fixture.snapshot.threads[0]!;
          const sequence = chatViewFixture.fixture.snapshot.snapshotSequence + 1;
          const thread = {
            ...current,
            activities: [
              ...current.activities,
              {
                id: EventId.make(`processed-before-unknown-${draftState}-${sequence}`),
                kind: "task.progress",
                tone: "info" as const,
                summary: "Steer processing",
                payload: {
                  taskId: `codex-turn-steer-processing:${activeTurnId}`,
                  messageId,
                  detail: "Codex app-server began processing turn/steer.",
                },
                turnId: activeTurnId,
                sequence,
                createdAt: new Date().toISOString(),
              },
            ],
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
        };
        emitProcessing(MessageId.make(`processed-before-unknown-sibling-${draftState}`));
        await waitForLayout();
        expect(document.querySelector('[data-cafe-followup-steering="true"]')).not.toBeNull();
        expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt).toBe(text);
        emitProcessing(command.message.messageId);
        await vi.waitFor(() =>
          expect(document.querySelector('[data-cafe-followup-steering="true"]')).toBeNull(),
        );
        // Provider processing is allowed to settle this brand-new exact
        // message before the orchestration command's transport response.
        expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt).toBe(text);
        if (draftState === "newer-edited") {
          useComposerDraftStore.getState().setPrompt(THREAD_REF, newerDraft);
        }
        rejectSteerReceipt!(new Error("SocketCloseError: 1006"));
        await vi.waitFor(() => {
          expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt ?? "").toBe(
            draftState === "newer-edited" ? newerDraft : "",
          );
        });
        await waitForLayout();
        expect(document.querySelector('[data-cafe-followup-steering="true"]')).toBeNull();
        expect(document.querySelector('button[aria-label="Retry delivery"]')).toBeNull();
        expect(document.body.textContent).not.toContain("Failed to steer turn.");
        expect(
          [...document.querySelectorAll<HTMLElement>('[data-message-role="user"]')].filter((node) =>
            node.textContent?.includes(text),
          ),
        ).toHaveLength(1);
        expect(
          dispatchSpy.mock.calls.filter(([value]) => value.type === "thread.turn.steer"),
        ).toHaveLength(1);
      } finally {
        rejectSteerReceipt?.(new Error("SocketCloseError: 1006"));
        dispatchSpy.mockRestore();
        await mounted.cleanup();
      }
    },
  );

  it("clears a submitted Gemini steer while the turn and other steering rows stay active", async (testContext) => {
    const owner = createChatViewCallerOwner(testContext, mountChatView, { label: "pending-steer" });
    await owner.run(async () => {
      const activeTurnId = TurnId.make("turn-gemini-steer-disposition");
      const instanceId = ProviderInstanceId.make("gemini-browser-steer");
      const driver = ProviderDriverKind.make("gemini");
      const modelSelection = createModelSelection(instanceId, "gemini-4-carbon");
      const base = createSnapshotForTargetUser({
        targetMessageId: MessageId.make("gemini-steer-original"),
        targetText: "Keep working on this task",
        sessionStatus: "running",
        history: "essential",
      });
      let thread: OrchestrationReadModel["threads"][number] = {
        ...base.threads[0]!,
        modelSelection,
        latestTurn: {
          turnId: activeTurnId,
          state: "running",
          requestedAt: isoAt(1_000),
          startedAt: isoAt(1_001),
          completedAt: null,
          assistantMessageId: null,
        },
        session: {
          ...base.threads[0]!.session!,
          providerName: driver,
          providerInstanceId: instanceId,
          subagentRuntimeId: SUBAGENT_RUNTIME_ID,
          activeTurnId,
        },
      };
      let sequence = base.snapshotSequence;
      const admissions: { messageId: MessageId; text: string; intentSequence: number }[] = [];
      await owner.mount({
        viewport: DEFAULT_VIEWPORT,
        snapshot: { ...base, threads: [thread] },
        configureFixture: (fixture) => {
          fixture.serverConfig = {
            ...fixture.serverConfig,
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
            providers: [
              {
                ...fixture.serverConfig.providers[0]!,
                driver,
                instanceId,
                models: [
                  {
                    slug: modelSelection.model,
                    name: "Gemini 4 Carbon",
                    isCustom: false,
                    capabilities: createModelCapabilities({ optionDescriptors: [] }),
                  },
                ],
                runtimeCapabilities: { liveSteer: "supported", threadGoals: "unsupported" },
              },
            ],
          };
        },
        resolveRpc: (body) => {
          if (body._tag !== ORCHESTRATION_WS_METHODS.dispatchCommand) return undefined;
          const intentSequence = ++sequence;
          if (body.type === "thread.turn.steer") {
            const message = body.message as { messageId: MessageId; text: string };
            admissions.push({ ...message, intentSequence });
          }
          return { sequence: intentSequence };
        },
      });
      await owner.own("config", () => waitForServerConfigToApply());

      const steeringRows = () => [
        ...document.querySelectorAll('[data-cafe-followup-steering="true"]'),
      ];
      const prompts = ["Use the latest proof notes", "Check the proof from another angle"];
      for (const [index, prompt] of prompts.entries()) {
        const editor = page.getByTestId("composer-editor");
        await owner.own("editor", () => editor.fill(prompt));
        await owner.own("input", () => userEvent.keyboard("{Control>}{Enter}{/Control}"));
        await owner.own("request", () =>
          vi.waitFor(() => {
            expect(admissions).toHaveLength(index + 1);
            expect(steeringRows()).toHaveLength(index + 1);
            expect(
              useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt ?? "",
            ).toBe("");
          }),
        );
      }

      const [first, second] = [admissions[0]!, admissions[1]!];
      thread = {
        ...thread,
        messages: [
          ...thread.messages,
          ...admissions.map((message) => ({
            ...createUserMessage({
              id: message.messageId,
              text: message.text,
              offsetSeconds: 1_010,
            }),
            turnId: activeTurnId,
          })),
        ],
      };
      const publishReceipt = (input: {
        messageId: MessageId;
        intentSequence: number;
        outcome?: "unconfirmed";
        turnId?: TurnId;
        runtimeId?: SubagentRuntimeId;
      }) => {
        owner.assertActive();
        const {
          turnId = activeTurnId,
          runtimeId = SUBAGENT_RUNTIME_ID,
          messageId,
          intentSequence,
          outcome,
        } = input;
        sequence += 1;
        thread = {
          ...thread,
          activities: [
            ...thread.activities,
            {
              id: EventId.make(`gemini-steer-receipt-${sequence}`),
              kind:
                outcome === undefined
                  ? GEMINI_STEER_SUBMISSION_ACTIVITY_KIND
                  : GEMINI_STEER_SETTLEMENT_ACTIVITY_KIND,
              tone: outcome === undefined ? "info" : "error",
              summary:
                outcome === undefined ? "Steer accepted" : "Gemini steer outcome unconfirmed",
              payload: {
                provider: driver,
                providerInstanceId: instanceId,
                subagentRuntimeId: runtimeId,
                messageId,
                intentSequence,
                ...(outcome === undefined ? {} : { outcome }),
              },
              turnId,
              sequence,
              createdAt: isoAt(1_010 + sequence),
            },
          ],
        };
        chatViewFixture.fixture.snapshot = {
          ...base,
          snapshotSequence: sequence,
          threads: [thread],
        };
        rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
          kind: "snapshot",
          snapshot: { snapshotSequence: sequence, thread },
        });
      };

      publishReceipt({ ...first, turnId: TurnId.make("foreign-turn") });
      publishReceipt({
        ...first,
        runtimeId: SubagentRuntimeId.make("d1d01895-dadd-4125-887e-f5d860568925"),
      });
      publishReceipt({ ...first, intentSequence: first.intentSequence - 1 });
      await owner.own("layout", () => waitForLayout());
      expect(steeringRows()).toHaveLength(2);

      publishReceipt(first);
      const submittedAt = formatTimestamp(isoAt(1_010 + sequence), "locale");
      await owner.own("processing", () =>
        vi.waitFor(() => {
          expect(steeringRows()).toHaveLength(1);
          expect(steeringRows()[0]?.textContent).toContain(prompts[1]);
          const submitted = document.querySelector('[data-steer-receipt="submitted"]')?.textContent;
          expect(submitted).toContain("Submitted to Gemini");
          expect(submitted).toContain(submittedAt);
          expect(submitted).not.toContain(formatTimestamp(isoAt(1_001), "locale"));
          expect(document.querySelector('[data-steer-receipt="picked-up"]')).toBeNull();
        }),
      );
      publishReceipt({ ...second, outcome: "unconfirmed" });
      await owner.own("processing", () =>
        vi.waitFor(() => {
          expect(steeringRows()).toHaveLength(0);
          expect(document.querySelectorAll('[data-steer-receipt="unconfirmed"]')).toHaveLength(1);
        }),
      );
      // An ACP submission is a real handoff, never an assertion of pickup.
      // Only that same request's later uncertain outcome may replace it.
      publishReceipt({ ...first, outcome: "unconfirmed" });
      const settledAt = formatTimestamp(isoAt(1_010 + sequence), "locale");
      await owner.own("processing", () =>
        vi.waitFor(() => {
          expect(document.querySelectorAll('[data-steer-receipt="unconfirmed"]')).toHaveLength(2);
          expect(
            Array.from(document.querySelectorAll('[data-steer-receipt="unconfirmed"]')).some(
              (row) => row.textContent?.includes(settledAt),
            ),
          ).toBe(true);
          expect(document.querySelector('[data-steer-receipt="submitted"]')).toBeNull();
        }),
      );
      expect(selectThreadByRef(useStore.getState(), THREAD_REF)?.session?.activeTurnId).toBe(
        activeTurnId,
      );
      for (const prompt of prompts) {
        await owner.own("canonical", () =>
          expect.element(page.getByText(prompt, { exact: true })).toBeVisible(),
        );
      }
      expect(wsRequests.filter((request) => request.type === "thread.turn.steer")).toHaveLength(2);
      expect(wsRequests.filter((request) => request.type === "thread.turn.start")).toHaveLength(0);
    });
  });

  it("settles a pending steer only from an exact successful delivery receipt", async () => {
    const activeTurnId = "turn-steer-delivery-receipt" as TurnId;
    const baseSnapshot = createSnapshotForTargetUser({
      targetMessageId: "msg-user-steer-delivery-receipt" as MessageId,
      targetText: "delivery receipt target",
      sessionStatus: "running",
    });
    const runningSnapshot: OrchestrationReadModel = {
      ...baseSnapshot,
      threads: baseSnapshot.threads.map((thread) =>
        Object.assign({}, thread, {
          latestTurn: {
            turnId: activeTurnId,
            state: "running" as const,
            requestedAt: isoAt(1_000),
            startedAt: isoAt(1_001),
            completedAt: null,
            assistantMessageId: null,
          },
          session: {
            ...thread.session!,
            status: "running" as const,
            activeTurnId,
            updatedAt: isoAt(1_001),
          },
          updatedAt: isoAt(1_001),
        }),
      ),
    };
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: runningSnapshot,
      configureFixture: (testFixture) => {
        testFixture.serverConfig = {
          ...testFixture.serverConfig,
          providers: testFixture.serverConfig.providers.map((provider) => ({
            ...provider,
            runtimeCapabilities: {
              liveSteer: "supported" as const,
              threadGoals: "unsupported" as const,
            },
          })),
        };
      },
      resolveRpc: (body) => {
        if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
          return { sequence: chatViewFixture.fixture.snapshot.snapshotSequence + 1 };
        }
        return undefined;
      },
    });

    try {
      useComposerDraftStore.getState().setPrompt(THREAD_REF, "Deliver this steer exactly once");
      const queueButton = await waitForElement(
        () => document.querySelector<HTMLButtonElement>('button[aria-label="Queue message"]'),
        "Unable to find the running composer Send button.",
      );
      queueButton.click();
      const steerButton = await waitForElement(
        () =>
          document.querySelector<HTMLButtonElement>(
            '[data-cafe-followup-queue="true"] .cafe-followup-steer-button',
          ),
        "Unable to find the queued follow-up Send action.",
      );
      steerButton.click();

      let dispatchedMessageId: MessageId | null = null;
      await vi.waitFor(
        () => {
          const request = wsRequests.find(
            (candidate) =>
              candidate._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              candidate.type === "thread.turn.steer",
          ) as
            | {
                readonly type: "thread.turn.steer";
                readonly message: { readonly messageId: MessageId };
              }
            | undefined;
          dispatchedMessageId = request?.message.messageId ?? null;
          expect(dispatchedMessageId).not.toBeNull();
          expect(
            document.querySelector('[aria-label="Follow-up steering into active turn"]'),
          ).not.toBeNull();
        },
        { timeout: 8_000, interval: 16 },
      );

      const emitReceiptActivity = (input: {
        readonly id: string;
        readonly kind: string;
        readonly payload: unknown;
      }) => {
        const currentThread = chatViewFixture.fixture.snapshot.threads[0]!;
        const snapshotSequence = chatViewFixture.fixture.snapshot.snapshotSequence + 1;
        const nextThread: OrchestrationReadModel["threads"][number] = {
          ...currentThread,
          activities: [
            ...currentThread.activities,
            {
              id: EventId.make(input.id),
              tone: "info",
              kind: input.kind,
              summary: "Steer delivery state changed",
              payload: input.payload,
              turnId: activeTurnId,
              // The server and live store project the enclosing durable
              // event's sequence, never the count of retained activity rows.
              sequence: snapshotSequence,
              createdAt: isoAt(1_010 + snapshotSequence),
            },
          ],
          updatedAt: isoAt(1_010 + snapshotSequence),
        };
        chatViewFixture.fixture.snapshot = {
          ...chatViewFixture.fixture.snapshot,
          snapshotSequence,
          threads: [nextThread],
        };
        rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
          kind: "snapshot",
          snapshot: { snapshotSequence, thread: nextThread },
        });
      };

      emitReceiptActivity({
        id: "activity-pre-io-steer-warning",
        kind: "runtime.warning",
        payload: {
          provider: "codex",
          messageId: dispatchedMessageId!,
          delivery: "next-turn",
        },
      });
      await waitForLayout();
      expect(
        document.querySelector('[aria-label="Follow-up steering into active turn"]'),
      ).not.toBeNull();

      emitReceiptActivity({
        id: "activity-steer-delivered",
        kind: "provider.turn.steer.delivered",
        payload: {
          provider: "codex",
          messageId: dispatchedMessageId!,
          deliveredTurnId: "turn-delivered-next",
          delivery: "next-turn",
          reason: "active-turn-ended-before-steer",
        },
      });
      await vi.waitFor(
        () => {
          expect(
            document.querySelector('[aria-label="Follow-up steering into active turn"]'),
          ).toBeNull();
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps a same-id retry pending until that retry generation fails", async () => {
    const activeTurnId = "turn-same-id-steer-retry" as TurnId;
    const messageId = "msg-same-id-steer-retry" as MessageId;
    const baseSnapshot = createSnapshotForTargetUser({
      targetMessageId: "msg-user-same-id-steer-target" as MessageId,
      targetText: "same-id steer target",
      sessionStatus: "running",
    });
    const retryMessage = {
      ...createUserMessage({
        id: messageId,
        text: "Retry this exact message",
        offsetSeconds: 2_000,
      }),
      turnId: activeTurnId,
    };
    const oldFailure = {
      id: EventId.make("activity-old-same-id-steer-failure"),
      tone: "error" as const,
      kind: "provider.turn.steer.failed",
      summary: "Codex could not steer the compact turn",
      payload: {
        provider: "codex",
        messageId,
        intentSequence: 41,
        retryableFollowUp: true,
        codexNonSteerableTurnKind: "compact",
      },
      turnId: activeTurnId,
      sequence: 42,
      createdAt: isoAt(2_002),
    };
    const runningSnapshot: OrchestrationReadModel = {
      ...baseSnapshot,
      threads: baseSnapshot.threads.map((thread) =>
        Object.assign({}, thread, {
          messages: [...thread.messages, retryMessage],
          activities: [oldFailure],
          latestTurn: {
            turnId: activeTurnId,
            state: "running" as const,
            requestedAt: isoAt(1_900),
            startedAt: isoAt(1_901),
            completedAt: null,
            assistantMessageId: null,
          },
          session: {
            ...thread.session!,
            status: "running" as const,
            activeTurnId,
            updatedAt: isoAt(2_003),
          },
          updatedAt: isoAt(2_003),
        }),
      ),
    };
    const currentIntentSequence = 77;
    let releaseRetryReceipt: (() => void) | undefined;
    const retryReceipt = new Promise<{ sequence: number }>((resolve) => {
      releaseRetryReceipt = () => resolve({ sequence: currentIntentSequence });
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: runningSnapshot,
      configureFixture: (testFixture) => {
        testFixture.serverConfig = {
          ...testFixture.serverConfig,
          providers: testFixture.serverConfig.providers.map((provider) => ({
            ...provider,
            runtimeCapabilities: {
              liveSteer: "supported" as const,
              threadGoals: "unsupported" as const,
            },
          })),
        };
      },
      resolveRpc: (body) =>
        body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand ? retryReceipt : undefined,
    });

    try {
      await vi.waitFor(
        () => {
          const steerButton = document.querySelector<HTMLButtonElement>(
            '[data-cafe-followup-queue="true"] .cafe-followup-steer-button',
          );
          const automaticallyDispatched = wsRequests.some(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "thread.turn.steer",
          );
          expect(steerButton !== null || automaticallyDispatched).toBe(true);
        },
        { timeout: 8_000, interval: 16 },
      );
      // Compact-blocked retries can become immediately eligible and be
      // auto-steered; click only when the visible shelf action won the race.
      document
        .querySelector<HTMLButtonElement>(
          '[data-cafe-followup-queue="true"] .cafe-followup-steer-button',
        )
        ?.click();

      await vi.waitFor(
        () => {
          expect(
            wsRequests.some(
              (request) =>
                request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                request.type === "thread.turn.steer" &&
                (
                  request as unknown as {
                    readonly message: { readonly messageId: MessageId };
                  }
                ).message.messageId === messageId,
            ),
          ).toBe(true);
          // The old generation-41 failure remains in the snapshot, but must
          // not settle the generation-77 retry that reused its MessageId.
          expect(
            document.querySelector('[aria-label="Follow-up steering into active turn"]'),
          ).not.toBeNull();
        },
        { timeout: 8_000, interval: 16 },
      );

      const emitRetryObservation = (input: {
        id: string;
        kind: string;
        payload: Record<string, unknown>;
        sequence: number;
      }) => {
        const currentThread = chatViewFixture.fixture.snapshot.threads[0]!;
        const snapshotSequence =
          Math.max(chatViewFixture.fixture.snapshot.snapshotSequence, input.sequence) + 1;
        const nextThread = {
          ...currentThread,
          activities: [
            ...currentThread.activities,
            {
              id: EventId.make(input.id),
              tone: "info" as const,
              kind: input.kind,
              summary: "private receipt payload must not be previewed",
              payload: input.payload,
              turnId: activeTurnId,
              sequence: input.sequence,
              createdAt: new Date().toISOString(),
            },
          ],
        };
        chatViewFixture.fixture.snapshot = {
          ...chatViewFixture.fixture.snapshot,
          snapshotSequence,
          threads: [nextThread],
        };
        rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
          kind: "snapshot",
          snapshot: { snapshotSequence, thread: nextThread },
        });
      };
      const badge = () => document.querySelector<HTMLElement>("[data-steering-status]");
      emitRetryObservation({
        id: "old-acceptance-before-current-ack",
        kind: "provider.turn.steer.accepted",
        payload: {
          provider: "codex",
          messageId,
          acceptedTurnId: activeTurnId,
          intentSequence: 41,
        },
        sequence: 78,
      });
      emitRetryObservation({
        id: "old-processing-before-current-ack",
        kind: "task.progress",
        payload: {
          taskId: `codex-turn-steer-processing:${activeTurnId}`,
          messageId,
          detail: "Codex app-server began processing turn/steer.",
        },
        sequence: 75,
      });
      await waitForLayout();
      expect(badge()?.dataset.steeringStatus).toBe("sending");
      expect(document.querySelectorAll('[data-cafe-followup-steering="true"]')).toHaveLength(1);
      releaseRetryReceipt!();
      await waitForLayout();
      expect(badge()?.dataset.steeringStatus).toBe("sending");
      emitRetryObservation({
        id: "old-recovery-after-current-ack",
        kind: "provider.turn.steer.delivered",
        payload: {
          provider: "codex",
          messageId,
          intentSequence: 41,
          deliveredTurnId: "old-recovered-turn",
          delivery: "next-turn",
          reason: "active-turn-ended-before-steer",
        },
        sequence: 79,
      });
      await waitForLayout();
      expect(badge()?.dataset.steeringStatus).toBe("sending");
      emitRetryObservation({
        id: "current-acceptance-after-current-ack",
        kind: "provider.turn.steer.accepted",
        payload: {
          provider: "codex",
          messageId,
          acceptedTurnId: activeTurnId,
          intentSequence: currentIntentSequence,
        },
        sequence: 80,
      });
      await vi.waitFor(() => expect(badge()?.dataset.steeringStatus).toBe("received"));
      expect(badge()?.textContent).toBe("Accepted");
      const currentThread = chatViewFixture.fixture.snapshot.threads[0]!;
      const snapshotSequence = chatViewFixture.fixture.snapshot.snapshotSequence + 1;
      const nextThread: OrchestrationReadModel["threads"][number] = {
        ...currentThread,
        activities: [
          ...currentThread.activities,
          {
            ...oldFailure,
            id: EventId.make("activity-current-same-id-steer-failure"),
            payload: { ...oldFailure.payload, intentSequence: currentIntentSequence },
            sequence: 81,
            createdAt: new Date().toISOString(),
          },
        ],
        updatedAt: new Date().toISOString(),
      };
      chatViewFixture.fixture.snapshot = {
        ...chatViewFixture.fixture.snapshot,
        snapshotSequence,
        threads: [nextThread],
      };
      rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
        kind: "snapshot",
        snapshot: { snapshotSequence, thread: nextThread },
      });
      await vi.waitFor(
        () => {
          expect(
            document.querySelector('[aria-label="Follow-up steering into active turn"]'),
          ).toBeNull();
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      releaseRetryReceipt?.();
      await mounted.cleanup();
    }
  });

  it("parks a rejected automatic file steer and retries only the exact message on explicit request", async () => {
    const activeTurnId = "turn-rejected-automatic-steer" as TurnId;
    const messageId = MessageId.make("message-rejected-automatic-steer");
    const text = "Keep this exact prompt and attached source";
    const attachments = [
      {
        type: "file" as const,
        id: "durable-file",
        name: "source.tex",
        mimeType: "text/plain",
        sizeBytes: 42,
      },
    ];
    const baseSnapshot = createSnapshotForTargetUser({
      targetMessageId: MessageId.make("original-user"),
      targetText: "Original request",
      sessionStatus: "running",
    });
    const snapshot: OrchestrationReadModel = {
      ...baseSnapshot,
      threads: baseSnapshot.threads.map((thread) => ({
        ...thread,
        messages: [
          ...thread.messages,
          {
            ...createUserMessage({ id: messageId, text, offsetSeconds: 2_000 }),
            attachments,
            turnId: activeTurnId,
          },
        ],
        activities: [
          {
            id: EventId.make("compact-steer-failure"),
            tone: "error",
            kind: "provider.turn.steer.failed",
            summary: "Steer postponed during compaction",
            payload: {
              provider: "codex",
              messageId,
              retryableFollowUp: true,
              codexNonSteerableTurnKind: "compact",
            },
            turnId: activeTurnId,
            sequence: 1,
            createdAt: isoAt(2_001),
          },
        ],
        latestTurn: {
          turnId: activeTurnId,
          state: "running",
          requestedAt: isoAt(1_900),
          startedAt: isoAt(1_901),
          completedAt: null,
          assistantMessageId: null,
        },
        session: { ...thread.session!, status: "running", activeTurnId, updatedAt: isoAt(2_002) },
        updatedAt: isoAt(2_002),
      })),
    };
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot,
      configureFixture: (testFixture) => {
        testFixture.serverConfig = {
          ...testFixture.serverConfig,
          providers: testFixture.serverConfig.providers.map((provider) => ({
            ...provider,
            runtimeCapabilities: { liveSteer: "supported", threadGoals: "unsupported" },
          })),
        };
      },
      resolveRpc: (body) =>
        body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand && body.type === "thread.turn.steer"
          ? failBrowserWsRpc(
              new OrchestrationDispatchCommandError({
                message: "Message identity is already bound to different content in this thread.",
              }),
            )
          : undefined,
    });
    const steerRequests = () =>
      wsRequests.filter(
        (request) =>
          request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
          request.type === "thread.turn.steer",
      );
    try {
      await expect.element(page.getByRole("button", { name: "Retry delivery" })).toBeEnabled();
      expect(steerRequests()).toHaveLength(1);
      expect(document.body.textContent).toContain("1 steer needs attention");
      expect(document.body.textContent).not.toContain("1 steer waiting for compaction");
      // Repeated provider snapshots used to repeatedly remove/reinsert the
      // row and create a fresh command for the same permanent rejection.
      for (let revision = 1; revision <= 3; revision += 1) {
        const thread = chatViewFixture.fixture.snapshot.threads[0]!;
        const snapshotSequence = chatViewFixture.fixture.snapshot.snapshotSequence + 1;
        const nextThread = { ...thread, updatedAt: isoAt(2_010 + revision) };
        chatViewFixture.fixture.snapshot = {
          ...chatViewFixture.fixture.snapshot,
          snapshotSequence,
          threads: [nextThread],
        };
        rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
          kind: "snapshot",
          snapshot: { snapshotSequence, thread: nextThread },
        });
        await waitForLayout();
      }
      expect(steerRequests()).toHaveLength(1);
      await page.getByRole("button", { name: "Retry delivery" }).click();
      await expect.element(page.getByRole("button", { name: "Retry delivery" })).toBeEnabled();
      expect(steerRequests()).toHaveLength(2);
      for (const request of steerRequests()) {
        expect(request.message).toEqual({ messageId, role: "user", text, attachments });
      }
      await waitForLayout();
      expect(steerRequests()).toHaveLength(2);
    } finally {
      await mounted.cleanup();
    }
  });

  it("rechecks a legacy completed-root queue once and preserves a fresh rejection without looping", async () => {
    const activeTurnId = "turn-legacy-root-children-active" as TurnId;
    const messageId = MessageId.make("message-legacy-root-retry");
    const text = "Preserve this exact queued follow-up";
    const baseSnapshot = createSnapshotForTargetUser({
      targetMessageId: MessageId.make("original-root-user"),
      targetText: "Original root work",
      sessionStatus: "running",
    });
    const oldFailure = {
      id: EventId.make("legacy-root-failure"),
      tone: "error" as const,
      kind: "provider.turn.steer.failed",
      summary: "Provider steer queued",
      payload: {
        messageId,
        intentSequence: 41,
        retryableFollowUp: true,
        recoveryBarrier: "newer-turn-active",
      },
      turnId: activeTurnId,
      sequence: 42,
      createdAt: isoAt(2_002),
    };
    const snapshot: OrchestrationReadModel = {
      ...baseSnapshot,
      threads: baseSnapshot.threads.map((thread) => ({
        ...thread,
        messages: [
          ...thread.messages,
          {
            ...createUserMessage({ id: messageId, text, offsetSeconds: 2_000 }),
            turnId: activeTurnId,
          },
        ],
        activities: [
          {
            id: EventId.make("legacy-root-completion-deferred"),
            tone: "info",
            kind: "runtime.warning",
            summary: "Runtime warning",
            payload: {
              message: "Codex root turn completed; waiting for 3 routed subagent threads.",
              detail: { rootCompletedAt: isoAt(1_950), childThreadCount: 3 },
            },
            turnId: activeTurnId,
            sequence: 40,
            createdAt: isoAt(1_950),
          },
          oldFailure,
        ],
        latestTurn: {
          turnId: activeTurnId,
          state: "running",
          requestedAt: isoAt(1_900),
          startedAt: isoAt(1_901),
          completedAt: null,
          assistantMessageId: null,
        },
        session: { ...thread.session!, status: "running", activeTurnId, updatedAt: isoAt(2_003) },
        updatedAt: isoAt(2_003),
      })),
    };
    let releaseRootRecheckReceipt: (() => void) | undefined;
    const rootRecheckReceipt = new Promise<{ sequence: number }>((resolve) => {
      releaseRootRecheckReceipt = () => resolve({ sequence: 77 });
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot,
      configureFixture: (testFixture) => {
        testFixture.serverConfig = {
          ...testFixture.serverConfig,
          providers: testFixture.serverConfig.providers.map((provider) => ({
            ...provider,
            runtimeCapabilities: { liveSteer: "supported", threadGoals: "unsupported" },
          })),
        };
      },
      resolveRpc: (body) =>
        body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand ? rootRecheckReceipt : undefined,
    });
    const steerRequests = () =>
      wsRequests.filter(
        (request) =>
          request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
          request.type === "thread.turn.steer",
      );
    try {
      await vi.waitFor(() => expect(steerRequests()).toHaveLength(1));
      expect(steerRequests()[0]?.message).toEqual({
        messageId,
        role: "user",
        text,
        attachments: [],
      });
      await vi.waitFor(() =>
        expect(
          document.querySelector('[aria-label="Follow-up steering into active turn"]'),
        ).not.toBeNull(),
      );

      const staleRejectedAt = new Date().toISOString();
      const staleSequence = Math.max(chatViewFixture.fixture.snapshot.snapshotSequence, 43) + 1;
      const staleThread = {
        ...chatViewFixture.fixture.snapshot.threads[0]!,
        messages: chatViewFixture.fixture.snapshot.threads[0]!.messages.map((message) =>
          message.id === messageId ? { ...message, completedAt: staleRejectedAt } : message,
        ),
        activities: [
          ...chatViewFixture.fixture.snapshot.threads[0]!.activities,
          {
            ...oldFailure,
            id: EventId.make("old-blocked-root-recheck-before-new-ack"),
            payload: { ...oldFailure.payload, recoveryBarrier: "active-turn-not-idle" },
            sequence: 43,
            createdAt: staleRejectedAt,
          },
        ],
      };
      chatViewFixture.fixture.snapshot = {
        ...chatViewFixture.fixture.snapshot,
        snapshotSequence: staleSequence,
        threads: [staleThread],
      };
      rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
        kind: "snapshot",
        snapshot: { snapshotSequence: staleSequence, thread: staleThread },
      });
      await waitForLayout();
      expect(document.querySelector('[data-cafe-followup-steering="true"]')).not.toBeNull();
      expect(document.querySelector('button[aria-label="Remove queued message"]')).toBeNull();
      releaseRootRecheckReceipt!();
      await waitForLayout();
      expect(document.querySelector('[data-cafe-followup-steering="true"]')).not.toBeNull();
      expect(document.querySelector('button[aria-label="Remove queued message"]')).toBeNull();
      expect(steerRequests()).toHaveLength(1);

      // Native state can change before the server reads it. A fresh guard
      // rejection must restore the shelf once and never repeat the old
      // generation's eligibility merely because child output keeps arriving.
      const rejectedAt = new Date().toISOString();
      for (let revision = 0; revision < 4; revision += 1) {
        const thread = chatViewFixture.fixture.snapshot.threads[0]!;
        const snapshotSequence = chatViewFixture.fixture.snapshot.snapshotSequence + 1;
        const nextThread: OrchestrationReadModel["threads"][number] = {
          ...thread,
          messages: thread.messages.map((message) =>
            message.id === messageId ? { ...message, completedAt: rejectedAt } : message,
          ),
          activities:
            revision === 0
              ? [
                  ...thread.activities,
                  {
                    ...oldFailure,
                    id: EventId.make("current-root-idle-recheck-rejected"),
                    payload: {
                      ...oldFailure.payload,
                      intentSequence: 77,
                      recoveryBarrier: "active-turn-not-idle",
                    },
                    sequence: 78,
                    createdAt: rejectedAt,
                  },
                ]
              : thread.activities,
          updatedAt: rejectedAt,
        };
        chatViewFixture.fixture.snapshot = {
          ...chatViewFixture.fixture.snapshot,
          snapshotSequence,
          threads: [nextThread],
        };
        rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
          kind: "snapshot",
          snapshot: { snapshotSequence, thread: nextThread },
        });
        await waitForLayout();
      }
      await vi.waitFor(() => {
        expect(document.body.textContent).toContain("1 follow-up requeued");
        expect(
          document.querySelector('[aria-label="Follow-up steering into active turn"]'),
        ).toBeNull();
      });
      expect(steerRequests()).toHaveLength(1);
    } finally {
      releaseRootRecheckReceipt?.();
      await mounted.cleanup();
    }
  });

  it("reconstructs more than 64 durable steer retries once after a reload", async () => {
    const activeTurnId = "turn-reload-retry-review" as TurnId;
    const baseSnapshot = createSnapshotForTargetUser({
      targetMessageId: "msg-user-reload-retry-target" as MessageId,
      targetText: "reload retry target",
      sessionStatus: "running",
    });
    const retryMessages = Array.from({ length: 65 }, (_, index) => ({
      ...createUserMessage({
        id: `msg-reload-retry-${index}` as MessageId,
        text: `Durable retry prompt ${index}`,
        offsetSeconds: 2_000 + index * 2,
      }),
      turnId: activeTurnId,
    }));
    const retryActivities = retryMessages.map((message, index) => ({
      id: EventId.make(`activity-reload-retry-${index}`),
      tone: "error" as const,
      kind: "provider.turn.steer.failed",
      summary: "Codex could not steer the review turn",
      payload: {
        provider: "codex",
        messageId: message.id,
        retryableFollowUp: true,
        codexNonSteerableTurnKind: "review",
      },
      turnId: activeTurnId,
      sequence: index + 1,
      createdAt: isoAt(2_001 + index * 2),
    }));
    const reloadSnapshot: OrchestrationReadModel = {
      ...baseSnapshot,
      threads: baseSnapshot.threads.map((thread) =>
        Object.assign({}, thread, {
          messages: [...thread.messages, ...retryMessages],
          activities: retryActivities,
          latestTurn: {
            turnId: activeTurnId,
            state: "running" as const,
            requestedAt: isoAt(1_900),
            startedAt: isoAt(1_901),
            completedAt: null,
            assistantMessageId: null,
          },
          session: {
            ...thread.session!,
            status: "running" as const,
            activeTurnId,
            updatedAt: isoAt(2_200),
          },
          updatedAt: isoAt(2_200),
        }),
      ),
    };
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: reloadSnapshot,
      configureFixture: (testFixture) => {
        testFixture.serverConfig = {
          ...testFixture.serverConfig,
          providers: testFixture.serverConfig.providers.map((provider) => ({
            ...provider,
            runtimeCapabilities: {
              liveSteer: "supported" as const,
              threadGoals: "unsupported" as const,
            },
          })),
        };
      },
    });

    try {
      await vi.waitFor(
        () => {
          expect(
            document.querySelectorAll('button[aria-label="Remove queued message"]').length,
          ).toBe(65);
          expect(document.body.textContent).toContain("65 steers waiting");
          expect(document.body.textContent).toContain("Durable retry prompt 0");
          expect(document.body.textContent).toContain("Durable retry prompt 64");
        },
        { timeout: 12_000, interval: 16 },
      );
      expect(
        wsRequests.some(
          (request) =>
            request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
            (request.type === "thread.turn.steer" || request.type === "thread.turn.start"),
        ),
      ).toBe(false);

      // Replaying the same canonical snapshot models reconnect hydration.
      // Every source MessageId must remain represented exactly once.
      const currentThread = chatViewFixture.fixture.snapshot.threads[0]!;
      const snapshotSequence = chatViewFixture.fixture.snapshot.snapshotSequence + 1;
      chatViewFixture.fixture.snapshot = {
        ...chatViewFixture.fixture.snapshot,
        snapshotSequence,
        threads: [{ ...currentThread, updatedAt: isoAt(2_201) }],
      };
      rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
        kind: "snapshot",
        snapshot: {
          snapshotSequence,
          thread: chatViewFixture.fixture.snapshot.threads[0]!,
        },
      });
      await waitForLayout();
      expect(document.querySelectorAll('button[aria-label="Remove queued message"]').length).toBe(
        65,
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps Send guarded when a mobile follow-up submits while expanded", async () => {
    const restoreTouchMediaQuery = forceOnScreenKeyboardMediaQuery();
    const mounted = await mountChatView({
      viewport: COMPACT_FOOTER_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-mobile-running-follow-up-send" as MessageId,
        targetText: "mobile running follow-up send target",
        sessionStatus: "running",
      }),
    });

    try {
      useComposerDraftStore
        .getState()
        .setPrompt(THREAD_REF, "Queue this mobile follow-up without interrupting");

      const expandButton = await waitForElement(
        () => document.querySelector<HTMLButtonElement>('button[aria-label="Expand composer"]'),
        "Unable to find the compact running composer expand button.",
      );
      expandButton.click();

      const footerQueueButton = await waitForElement(
        () =>
          document.querySelector<HTMLButtonElement>(
            '[data-chat-composer-actions="right"] button[aria-label="Queue message"]',
          ),
        "Unable to find the mobile footer Queue button.",
      );
      expect(
        document.querySelector<HTMLButtonElement>('button[aria-label="Stop generation"]'),
      ).toBeNull();

      // Let the synchronous expand gesture release before exercising the
      // next touch gesture, matching a real user tap after the keyboard has
      // opened rather than compressing both gestures into one animation frame.
      await waitForLayout();
      footerQueueButton.click();

      await waitForElement(
        () => document.querySelector<HTMLDivElement>('[data-cafe-followup-queue="true"]'),
        "The mobile follow-up queue did not appear after queuing.",
      );
      await waitForElement(
        () => document.querySelector<HTMLElement>('[data-chat-composer-mobile-collapsed="true"]'),
        "The mobile composer did not collapse after queuing.",
      );
      expect(document.querySelector('[data-chat-composer-footer="true"]')).toBeNull();
      expect(useComposerDraftStore.getState().draftsByThreadKey[THREAD_KEY]?.prompt ?? "").toBe("");
      expect(
        document.querySelector<HTMLButtonElement>('button[aria-label="Stop generation"]'),
      ).toBeNull();
      await waitForLayout();
      expect(
        wsRequests.some(
          (request) =>
            request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
            request.type === "thread.turn.interrupt",
        ),
      ).toBe(false);

      await waitForElement(
        () => document.querySelector<HTMLButtonElement>('button[aria-label="Stop generation"]'),
        "Stop did not return after the mobile post-send guard elapsed.",
      );
    } finally {
      await mounted.cleanup();
      restoreTouchMediaQuery();
    }
  });

  it("hides the collapsed mobile bottom toolbar and expands when swiped up", async () => {
    const restoreTouchMediaQuery = forceOnScreenKeyboardMediaQuery();
    const mounted = await mountChatView({
      viewport: COMPACT_FOOTER_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-mobile-collapsed-swipe" as MessageId,
        targetText: "mobile collapsed toolbar target",
      }),
    });

    try {
      const expandButton = await waitForElement(
        () => document.querySelector<HTMLButtonElement>('button[aria-label="Expand composer"]'),
        "Unable to find compact composer expand button.",
      );
      expect(document.querySelector('[data-chat-composer-footer="true"]')).toBeNull();

      const surface = document.querySelector<HTMLElement>(
        '[data-chat-composer-mobile-collapsed="true"]',
      );
      expect(surface).not.toBeNull();

      const startTouch = new Touch({
        identifier: 1,
        target: expandButton,
        clientX: 160,
        clientY: 720,
      });
      expandButton.dispatchEvent(
        new TouchEvent("touchstart", {
          bubbles: true,
          cancelable: true,
          touches: [startTouch],
          targetTouches: [startTouch],
          changedTouches: [startTouch],
        }),
      );
      const moveTouch = new Touch({
        identifier: 1,
        target: expandButton,
        clientX: 160,
        clientY: 670,
      });
      expandButton.dispatchEvent(
        new TouchEvent("touchmove", {
          bubbles: true,
          cancelable: true,
          touches: [moveTouch],
          targetTouches: [moveTouch],
          changedTouches: [moveTouch],
        }),
      );
      const endTouch = new Touch({
        identifier: 1,
        target: expandButton,
        clientX: 160,
        clientY: 660,
      });
      expandButton.dispatchEvent(
        new TouchEvent("touchend", {
          bubbles: true,
          cancelable: true,
          touches: [],
          targetTouches: [],
          changedTouches: [endTouch],
        }),
      );

      await vi.waitFor(
        () => {
          expect(document.querySelector('[data-chat-composer-footer="true"]')).not.toBeNull();
          const editor = document.querySelector<HTMLElement>('[data-testid="composer-editor"]');
          expect(editor?.getAttribute("contenteditable")).toBe("true");
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
      restoreTouchMediaQuery();
    }
  });

  it("keeps selected target provider across a failed cross-provider switch until the session switches", async (context) => {
    const owner = createChatViewCallerOwner(context, mountChatView, {
      label: "live-account-preparation",
    });
    const codexInstance = ProviderInstanceId.make("codex");
    const geminiInstance = ProviderInstanceId.make("gemini");
    const neonSelection = createModelSelection(geminiInstance, "gemini-pro-orchestrator-neon");
    let currentSequence = 1;

    await owner.run(async () => {
      await owner.mount({
        viewport: WIDE_FOOTER_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-codex-before-switch" as MessageId,
          targetText: "Previous Codex turn",
        }),
        configureFixture: (nextFixture) => {
          const snapshot = configureCrossProviderHandoffFixture(
            nextFixture,
            createModelSelection(codexInstance, "gpt-6.3-astra"),
            {
              status: "ready",
              providerInstanceId: codexInstance,
              providerName: ProviderDriverKind.make("codex"),
            },
          );
          nextFixture.snapshot = snapshot;
          currentSequence = snapshot.snapshotSequence;
        },
        resolveRpc: (body) => {
          if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
            currentSequence += 1;
            return { sequence: currentSequence };
          }
          return undefined;
        },
      });

      await owner.own("controls", () =>
        vi.waitFor(() => {
          expect(findComposerModelPickerElement()?.textContent).toContain("GPT-6.3 Astra");
        }),
      );

      await pickModelInComposer(owner, "gemini", "Orchestrator (Neon)");
      await owner.own("controls", () =>
        vi.waitFor(() => {
          expect(findComposerModelPickerElement()?.textContent).toContain("Orchestrator (Neon)");
          expect(
            useComposerDraftStore.getState().draftsByThreadKey[THREAD_KEY]?.activeProvider,
          ).toBe(geminiInstance);
        }),
      );

      await owner.own("editor", () => waitForComposerEditor());
      await owner.own("draft", () =>
        page.getByTestId("composer-editor").fill("Switch cleanly to neon"),
      );
      const sendButton = await waitForSendButton();
      await owner.own("send", () => page.elementLocator(sendButton).click());

      let sentMessageId: MessageId | null = null;
      await owner.own("request", () =>
        vi.waitFor(() => {
          const turnStarts = findDispatchedCommands(wsRequests, "thread.turn.start");
          expect(turnStarts).toHaveLength(1);
          expect(turnStarts[0]?.modelSelection).toEqual({
            instanceId: "gemini",
            model: "gemini-pro-orchestrator-neon",
          });
          sentMessageId = turnStarts[0]?.message?.messageId ?? null;
        }),
      );

      const baseSession = chatViewFixture.fixture.snapshot.threads[0]!.session!;
      const emitThreadEvent = (
        type: string,
        occurredAt: string,
        payload: Record<string, unknown>,
      ) => {
        currentSequence += 1;
        rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
          kind: "event",
          event: {
            type,
            sequence: currentSequence,
            eventId: EventId.make(`event-${type}-${currentSequence}`),
            aggregateKind: "thread",
            aggregateId: THREAD_ID,
            occurredAt,
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            payload,
          },
        });
        return currentSequence;
      };

      const failureDetail =
        "The previous Codex session could not confirm it was idle. No replacement was started.";
      emitThreadEvent("thread.meta-updated", isoAt(1_100), {
        threadId: THREAD_ID,
        modelSelection: neonSelection,
        updatedAt: isoAt(1_100),
      });
      const turnStartRequestedSeq = emitThreadEvent("thread.turn-start-requested", isoAt(1_101), {
        threadId: THREAD_ID,
        messageId: sentMessageId!,
        modelSelection: neonSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdAt: isoAt(1_101),
      });
      emitThreadEvent("thread.message-sent", isoAt(1_101), {
        threadId: THREAD_ID,
        messageId: sentMessageId!,
        role: "user",
        text: "Switch cleanly to neon",
        attachments: [],
        turnId: null,
        streaming: false,
        createdAt: isoAt(1_101),
        updatedAt: isoAt(1_101),
      });
      emitThreadEvent("thread.session-set", isoAt(1_102), {
        threadId: THREAD_ID,
        session: {
          ...baseSession,
          status: "ready",
          providerName: ProviderDriverKind.make("codex"),
          providerInstanceId: codexInstance,
          activeTurnId: null,
          lastError: failureDetail,
          updatedAt: isoAt(1_102),
        },
      });
      const failedSeq = currentSequence + 1;
      emitThreadEvent("thread.activity-appended", isoAt(1_102), {
        threadId: THREAD_ID,
        activity: {
          id: EventId.make("activity-codex-draining-failure"),
          tone: "error",
          kind: "provider.turn.start.failed",
          summary: "Provider turn start failed",
          payload: {
            messageId: sentMessageId!,
            intentSequence: turnStartRequestedSeq,
            detail: failureDetail,
          },
          turnId: null,
          sequence: failedSeq,
          createdAt: isoAt(1_102),
        },
      });

      await owner.own("controls", () =>
        vi.waitFor(() => {
          expect(document.querySelector('[data-message-send-failed="true"]')).not.toBeNull();
          expect(findComposerModelPickerElement()?.textContent).toContain("Orchestrator (Neon)");
          expect(findComposerModelPickerElement()?.textContent).not.toContain("GPT-6.2 Sol");
          expect(findComposerModelPickerElement()?.textContent).not.toContain("GPT-6.3 Astra");
          expect(
            useComposerDraftStore.getState().draftsByThreadKey[THREAD_KEY]?.activeProvider,
          ).toBe(geminiInstance);
        }),
      );

      const metaUpdatesBeforeRetry = findDispatchedCommands(
        wsRequests,
        "thread.meta.update",
      ).length;

      await owner.own("send", () =>
        page.getByRole("button", { name: "Retry", exact: true }).click(),
      );

      await owner.own("request", () =>
        vi.waitFor(() => {
          const turnStarts = findDispatchedCommands(wsRequests, "thread.turn.start");
          expect(turnStarts).toHaveLength(2);
          expect(turnStarts[1]?.modelSelection).toEqual({
            instanceId: "gemini",
            model: "gemini-pro-orchestrator-neon",
          });
          const metaUpdates = findDispatchedCommands(wsRequests, "thread.meta.update");
          expect(metaUpdates).toHaveLength(metaUpdatesBeforeRetry);
          for (const metaUpdate of metaUpdates) {
            if (metaUpdate.modelSelection) {
              expect(metaUpdate.modelSelection).toEqual({
                instanceId: "gemini",
                model: "gemini-pro-orchestrator-neon",
              });
            }
          }
        }),
      );

      emitThreadEvent("thread.session-set", isoAt(1_200), {
        threadId: THREAD_ID,
        session: {
          ...baseSession,
          status: "running",
          providerName: ProviderDriverKind.make("gemini"),
          providerInstanceId: geminiInstance,
          activeTurnId: TurnId.make("turn-gemini-handoff"),
          lastError: null,
          updatedAt: isoAt(1_200),
        },
      });

      await owner.own("canonical", () =>
        vi.waitFor(() => {
          expect(
            useComposerDraftStore.getState().draftsByThreadKey[THREAD_KEY]?.activeProvider ?? null,
          ).toBeNull();
          expect(findComposerModelPickerElement()?.textContent).toContain("Orchestrator (Neon)");
        }),
      );
    });
  });

  it("preserves a newer local model pick when deferred cross-provider session switch completes", async (context) => {
    const owner = createChatViewCallerOwner(context, mountChatView, {
      label: "live-account-preparation",
    });
    const codexInstance = ProviderInstanceId.make("codex");
    const geminiInstance = ProviderInstanceId.make("gemini");
    const neonSelection = createModelSelection(geminiInstance, "gemini-pro-orchestrator-neon");
    let currentSequence = 1;

    await owner.run(async () => {
      await owner.mount({
        viewport: WIDE_FOOTER_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-newer-local-pick" as MessageId,
          targetText: "Previous Codex turn",
        }),
        configureFixture: (nextFixture) => {
          const snapshot = configureCrossProviderHandoffFixture(nextFixture, neonSelection, {
            status: "ready",
            providerInstanceId: codexInstance,
            providerName: ProviderDriverKind.make("codex"),
          });
          nextFixture.snapshot = snapshot;
          currentSequence = snapshot.snapshotSequence;
        },
      });

      await pickModelInComposer(owner, "gemini", "Gemini Flash");
      await owner.own("controls", () =>
        vi.waitFor(() => {
          expect(findComposerModelPickerElement()?.textContent).toContain("Gemini Flash");
          expect(
            useComposerDraftStore.getState().draftsByThreadKey[THREAD_KEY]?.activeProvider,
          ).toBe(geminiInstance);
        }),
      );

      const baseSession = chatViewFixture.fixture.snapshot.threads[0]!.session!;
      currentSequence += 1;
      rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
        kind: "event",
        event: {
          type: "thread.session-set",
          sequence: currentSequence,
          eventId: EventId.make(`event-session-switch-${currentSequence}`),
          aggregateKind: "thread",
          aggregateId: THREAD_ID,
          occurredAt: isoAt(1_200),
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          payload: {
            threadId: THREAD_ID,
            session: {
              ...baseSession,
              status: "running",
              providerName: ProviderDriverKind.make("gemini"),
              providerInstanceId: geminiInstance,
              activeTurnId: TurnId.make("turn-gemini-handoff-newer-pick"),
              lastError: null,
              updatedAt: isoAt(1_200),
            },
          },
        },
      });

      await owner.own("canonical", () =>
        vi.waitFor(() => {
          expect(
            selectThreadByRef(useStore.getState(), THREAD_REF)?.session?.providerInstanceId,
          ).toBe(geminiInstance);
          expect(
            useComposerDraftStore.getState().draftsByThreadKey[THREAD_KEY]?.activeProvider,
          ).toBe(geminiInstance);
          expect(
            useComposerDraftStore.getState().draftsByThreadKey[THREAD_KEY]
              ?.modelSelectionByProvider[geminiInstance],
          ).toEqual(createModelSelection(geminiInstance, "gemini-flash"));
          expect(findComposerModelPickerElement()?.textContent).toContain("Gemini Flash");
        }),
      );
    });
  });
});
